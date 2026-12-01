// Run explicitly against a disposable DATABASE_URL with PostgreSQL and pgvector installed.
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Pool } from 'pg';
import { runMigrations } from '../infrastructure/database/migrate';
import { messageToEvent } from '../jobs/instagram-backfill-dm';
import { InstagramIngestionService, type InstagramEvent } from './instagram-ingestion.service';

test('backfill and live DMs share a canonical thread; 051 repairs only historical previews', async () => {
  assert.ok(process.env.DATABASE_URL, 'Use a disposable PostgreSQL DATABASE_URL');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const uploads: string[] = [];
  const migrations = join(__dirname, '../infrastructure/database/migrations');
  const migration = '051_instagram_dm_attachment_previews.sql';
  const baseline = mkdtempSync(join(tmpdir(), 'ig-before-051-'));
  const client = await pool.connect();
  try {
    cpSync(migrations, baseline, { recursive: true, filter: path => !path.endsWith(migration) });
    await runMigrations(client, baseline);
    const service = new InstagramIngestionService(
      pool,
      {
        async uploadFile(key) {
          uploads.push(key);
          return `s3://test-bucket/${key}`;
        },
      },
      async source =>
        source === 'mock-unavailable'
          ? undefined
          : {
              bytes: Buffer.from(source),
              contentType: 'image/jpeg',
            }
    );
    const dm: InstagramEvent = {
      platform: 'instagram',
      account: 'skirmshop',
      eventType: 'dm',
      direction: 'INBOUND',
      senderId: '10',
      peerId: '10',
      peerUsername: 'peer',
      conversationId: '10-20',
      providerConversationId: 'provider',
      messageId: 'm1',
      text: '',
      timestamp: '2026-01-02T10:00:00.000Z',
      peerAvatarUrl: 'mock-old',
    };
    await service.handleEvent(dm);
    const ownAliases = new Set(['20']);
    const conversation = {
      id: 'provider',
      participants: {
        data: [
          { id: '20', profile_picture_url: 'mock-own' },
          { id: '10', username: 'peer', profile_picture_url: 'mock-new' },
        ],
      },
    };
    const backfill = messageToEvent(
      'skirmshop',
      '20',
      ownAliases,
      conversation,
      {
        id: 'm1',
        from: { id: '10' },
        attachments: { data: [{ type: 'image' }] },
        created_time: dm.timestamp,
      },
      '2026-01-05T10:00:00.000Z'
    );
    assert.ok(backfill);
    await service.handleEvent(backfill);
    const echo = {
      ...dm,
      direction: 'OUTBOUND' as const,
      senderId: '20',
      messageId: 'm2',
      timestamp: '2026-01-03T10:00:00.000Z',
      peerAvatarUrl: 'mock-new',
      text: 'reply',
    };
    await service.handleEvent(echo);
    await service.handleEvent(echo);
    await service.handleEvent({ ...dm, timestamp: '2026-01-01T10:00:00.000Z' });
    await service.handleEvent({
      ...dm,
      timestamp: '2026-01-04T10:00:00.000Z',
      peerAvatarUrl: 'mock-unavailable',
    });
    await service.handleEvent({ ...dm, account: 'barbelpapis', peerAvatarUrl: 'mock-new' });
    assert.equal(uploads.length, 3, 'one object per observed version and account');
    assert.notEqual(uploads[1], uploads[2]);

    const conversations = await pool.query(`SELECT id, account_id, name, avatar_url,
      metadata->>'instagram_conversation_id' AS provider_id
      FROM conversations WHERE id LIKE 'ig_%' ORDER BY id`);
    assert.deepEqual(conversations.rows, [
      {
        id: 'ig_barbelpapis_thread_10-20',
        account_id: 'instagram:barbelpapis',
        name: 'peer',
        avatar_url: `s3://test-bucket/${uploads[2]}`,
        provider_id: 'provider',
      },
      {
        id: 'ig_skirmshop_thread_10-20',
        account_id: 'instagram:skirmshop',
        name: 'peer',
        avatar_url: `s3://test-bucket/${uploads[1]}`,
        provider_id: 'provider',
      },
    ]);
    const selectMessages = `SELECT wa_message_id, conversation_id, account_id, direction, content
      FROM messages WHERE platform = 'instagram' ORDER BY wa_message_id`;
    const before = (await pool.query(selectMessages)).rows;
    assert.deepEqual(
      before.map(row => [row.wa_message_id, row.direction, row.content]),
      [
        ['ig_barbelpapis_m1', 'INBOUND', ''],
        ['ig_skirmshop_m1', 'INBOUND', '📷 Foto'],
        ['ig_skirmshop_m2', 'OUTBOUND', 'reply'],
      ]
    );

    // Seed legacy provenance with the same writer. The current write records an
    // explicit false flag for literal bracketed text, something legacy rows lack.
    for (const [messageId, text, attachmentPreview] of [
      ['legacy', '[ig_reel]', undefined],
      ['literal', '[image]', false],
      ['caption', '[image] with a caption', undefined],
      ['edited', '[image]', undefined],
      ['foreign-source', '[image]', undefined],
    ] as const) {
      await service.handleEvent({
        ...dm,
        messageId,
        text,
        attachmentPreview,
        peerAvatarUrl: undefined,
      });
    }
    await pool.query(
      "UPDATE messages SET is_edited = true WHERE wa_message_id = 'ig_skirmshop_edited'"
    );
    await pool.query(
      "UPDATE messages SET metadata = '{}' WHERE wa_message_id = 'ig_skirmshop_foreign-source'"
    );
    const beforeMigration = (await pool.query(selectMessages)).rows;
    await runMigrations(client);
    await runMigrations(client);
    const ledger = await pool.query('SELECT adopted FROM schema_migrations WHERE version = $1', [
      migration,
    ]);
    assert.deepEqual(ledger.rows, [{ adopted: false }]);
    assert.equal((await pool.query(readFileSync(join(migrations, migration), 'utf8'))).rowCount, 0);
    assert.deepEqual(
      (await pool.query(selectMessages)).rows,
      beforeMigration.map(row =>
        row.wa_message_id === 'ig_skirmshop_legacy' ? { ...row, content: '🎬 Reel' } : row
      )
    );
  } finally {
    client.release();
    await pool.end();
    rmSync(baseline, { recursive: true, force: true });
  }
});
