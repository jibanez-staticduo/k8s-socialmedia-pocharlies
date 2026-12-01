"""Run the actual 048 migration twice against synthetic Telegram accounts."""
import asyncio
import os
from pathlib import Path

import asyncpg
import pytest

DSN = os.environ.get("TELEGRAM_SYNC_TEST_DATABASE_URL")
MIGRATION = (Path(__file__).resolve().parents[3] / "mcp-server/src/infrastructure/database/migrations"
             / "048_telegram_saved_messages_direction.sql")


@pytest.mark.skipif(not DSN, reason="TELEGRAM_SYNC_TEST_DATABASE_URL not set")
def test_repairs_only_proven_saved_messages_per_account():
    async def scenario():
        conn = await asyncpg.connect(DSN)
        try:
            await conn.execute("""
                CREATE TEMP TABLE social_accounts (id text, legacy_namespace text, channel text);
                CREATE TEMP TABLE conversations (
                    id text, account text, account_id text, is_group boolean, merged_into text
                );
                CREATE TEMP TABLE messages (
                    id serial, conversation_id text, account text, account_id text, platform text,
                    sender_wa_id text, direction text, is_forwarded boolean, metadata jsonb
                );
                INSERT INTO social_accounts VALUES
                    ('telegram:personal','personal','telegram'),
                    ('telegram:professional','professional','telegram'),
                    ('telegram:ambiguous','ambiguous','telegram'),
                    ('telegram:unknown','unknown','telegram'),
                    ('whatsapp:personal','personal','whatsapp');
                INSERT INTO conversations VALUES
                    ('tg_101','personal','telegram:personal',false,NULL),
                    ('professional:tg_202','professional',NULL,false,NULL),
                    ('professional:tg_101','professional','telegram:professional',false,NULL),
                    ('ambiguous:tg_101','ambiguous','telegram:ambiguous',false,NULL),
                    ('unknown:tg_101','unknown','telegram:unknown',false,NULL);
            """)

            async def message(account, chat, sender, *, direction="INBOUND", forwarded=False,
                              platform="telegram", account_id=None):
                prefix = "tg_" if account == "personal" else f"{account}:tg_"
                return await conn.fetchval("""
                    INSERT INTO messages (conversation_id, account, account_id, platform,
                                          sender_wa_id, direction, is_forwarded, metadata)
                    VALUES ($1, $2, $3, $4, $5, $6, $7,
                            jsonb_build_object('telegram_chat_id', $8::int, 'chat_type', 'private'))
                    RETURNING id
                """, f"{prefix}{chat}", account, account_id, platform, f"{prefix}{sender}",
                    direction, forwarded, chat)

            await message("personal", 202, 101, direction="OUTBOUND")
            await message("professional", 101, 202, direction="OUTBOUND")
            await message("ambiguous", 202, 101, direction="OUTBOUND")
            await message("ambiguous", 202, 303, direction="OUTBOUND")
            repairs = [await message("personal", 101, 101, account_id="telegram:personal"),
                       await message("professional", 202, 202)]
            preserved = [
                await message("personal", 101, 101, forwarded=True),
                await message("personal", 101, 202),
                await message("personal", 101, 101, platform="whatsapp"),
                await message("personal", 101, 101, account_id="telegram:professional"),
                await message("professional", 101, 101),
                await message("ambiguous", 101, 101),
                await message("unknown", 101, 101),
            ]

            assert await conn.execute(MIGRATION.read_text()) == "UPDATE 2"
            assert await conn.execute(MIGRATION.read_text()) == "UPDATE 0"
            rows = {r["id"]: r["direction"] for r in await conn.fetch(
                "SELECT id, direction FROM messages WHERE id = ANY($1::int[])", repairs + preserved
            )}
            assert rows == dict.fromkeys(repairs, "OUTBOUND") | dict.fromkeys(preserved, "INBOUND")
        finally:
            await conn.close()

    asyncio.run(scenario())
