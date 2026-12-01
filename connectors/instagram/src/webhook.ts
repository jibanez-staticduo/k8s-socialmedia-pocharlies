/**
 * Instagram Webhook Handler — Multi-account
 * Routes incoming events to the correct account based on recipient ID / business account ID.
 */

import { Router, Request, RequestHandler, Response } from 'express';
import pino from 'pino';
import { verifyMetaSignature } from '@mcp-socialmedia/shared';

const logger = pino({
  transport: { target: 'pino-pretty', options: { colorize: true } },
});

export interface WebhookEvent {
  type: 'dm' | 'comment' | 'mention' | 'story_mention' | 'unknown';
  senderId: string;
  senderUsername?: string;
  peerUsername?: string;
  direction?: 'INBOUND' | 'OUTBOUND';
  peerId?: string;
  providerConversationId?: string;
  conversationId?: string;
  messageId?: string;
  text?: string;
  mediaId?: string;
  timestamp: string;
  raw: unknown;
}

type EventCallback = (account: string, event: WebhookEvent) => void | Promise<void>;

interface MessagingEvent {
  sender?: { id?: string };
  recipient?: { id?: string };
  timestamp?: number | string;
  message?: {
    mid?: string;
    text?: string;
    is_echo?: boolean;
    attachments?: Array<{ type?: string }>;
  };
}

export function isOutboundDm(
  event: MessagingEvent,
  entryId: string | undefined,
  accounts: Map<string, string>
): boolean {
  const senderId = event.sender?.id;
  const senderAccount = senderId && accounts.get(senderId);
  return (
    event.message?.is_echo === true ||
    Boolean(event.message && senderAccount && entryId && accounts.get(entryId) === senderAccount)
  );
}

/** Match the peer-first key used for existing inbound DM rows. */
export function dmConversationId(peerId: string, ownId: string): string | undefined {
  return peerId && ownId ? `${peerId}-${ownId}` : undefined;
}

function dmEvent(value: MessagingEvent, outbound: boolean, ownId?: string): WebhookEvent {
  const senderId = value.sender?.id || '';
  const recipientId = value.recipient?.id || '';
  const peerId = outbound ? recipientId : senderId;
  const attachment = value.message?.attachments?.[0];
  return {
    type: 'dm',
    direction: outbound ? 'OUTBOUND' : 'INBOUND',
    senderId,
    peerId,
    conversationId: dmConversationId(peerId, ownId || (outbound ? senderId : recipientId)),
    messageId: value.message?.mid,
    text: value.message?.text || (attachment ? `[${attachment.type || 'attachment'}]` : undefined),
    timestamp: webhookTimestampToIso(value.timestamp),
    raw: value,
  };
}

/** The only logger surface the webhook needs; a test seam, pino satisfies it. */
export interface WebhookLog {
  warn(obj: Record<string, unknown>, msg: string): void;
}

interface RawBodyRequest extends Request {
  rawBody?: Buffer;
}

const REJECT_LOG_INTERVAL_MS = 10_000;

/**
 * DGX-2008: the Instagram webhook delivers `timestamp` in MILLISECONDS (Messenger does in
 * seconds); multiplying blindly by 1000 put every DM in the year ~58883, which sorted them
 * above everything in /messages. Heuristic by magnitude: > 1e12 is already ms.
 */
export function webhookTimestampToIso(ts: number | string | undefined): string {
  const n = typeof ts === 'string' ? parseInt(ts, 10) : ts;
  if (!n) return new Date().toISOString();
  return new Date(n > 1e12 ? n : n * 1000).toISOString();
}

/**
 * SKIRM-102: POST /webhook passes only with a valid `x-hub-signature-256` over the raw body
 * (kept by `express.json({ verify })`), checked before any effect: no 200, no log of the body.
 * No secrets configured → 503; header missing, malformed or not signed by any of them → 401.
 * Each rejection counts under its reason; one line per reason per interval is logged, with the
 * running count and never the body or the signature (the endpoint is reachable from any pod).
 */
export function webhookSignatureGuard(
  secrets: string[],
  { log = logger, now = Date.now }: { log?: WebhookLog; now?: () => number } = {}
): RequestHandler {
  const rejected = new Map<string, { count: number; loggedAt: number }>();
  const reject = (res: Response, status: number, reason: string): void => {
    const entry = rejected.get(reason) ?? { count: 0, loggedAt: -Infinity };
    rejected.set(reason, entry);
    entry.count++;
    if (now() - entry.loggedAt >= REJECT_LOG_INTERVAL_MS) {
      entry.loggedAt = now();
      log.warn({ reason, count: entry.count }, 'Webhook POST rejected');
    }
    res.sendStatus(status);
  };

  return (req, res, next) => {
    if (!secrets.length) return reject(res, 503, 'no_app_secret');
    const header = req.get('x-hub-signature-256');
    const rawBody = (req as RawBodyRequest).rawBody;
    if (rawBody && verifyMetaSignature(rawBody, header, secrets)) return next();
    reject(res, 401, header ? 'invalid_signature' : 'missing_signature');
  };
}

export function createWebhookRouter(
  verifyToken: string,
  bizIdToAccount: Map<string, string>,
  onEvent: EventCallback,
  { secrets, log = logger, ownIds }: { secrets: string[]; log?: WebhookLog; ownIds?: Map<string, string> }
): Router {
  const router = Router();

  if (!verifyToken) {
    log.warn({}, 'WEBHOOK_VERIFY_TOKEN is not set — GET /webhook answers 503 until it is');
  }
  if (!secrets.length) {
    log.warn(
      {},
      'No Meta app secret configured (FACEBOOK_APP_SECRET, INSTAGRAM_LOGIN_APP_SECRET, account app secrets) — POST /webhook answers 503'
    );
  }

  // Meta webhook verification (GET). Never compares against an empty token.
  // CONTRACT: http.instagram-connector.webhook.v1
  router.get('/webhook', (req: Request, res: Response) => {
    if (!verifyToken) {
      res.sendStatus(503);
      return;
    }
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];

    if (mode === 'subscribe' && token === verifyToken) {
      logger.info('Webhook verified successfully');
      res.status(200).send(challenge);
    } else {
      logger.warn('Webhook verification failed');
      res.sendStatus(403);
    }
  });

  // Resolve which account an entry belongs to
  function resolveAccount(entry: any): string {
    const messages: MessagingEvent[] = [
      ...(entry.messaging || []),
      ...(entry.changes || []).map((change: any) => change.value || {}),
    ];
    for (const value of messages) {
      const outbound = isOutboundDm(value, entry.id, bizIdToAccount);
      const accountId = outbound ? value.sender?.id : value.recipient?.id;
      const account = accountId && bizIdToAccount.get(accountId);
      if (account) return account;
    }
    return bizIdToAccount.get(entry.id) ?? bizIdToAccount.values().next().value ?? 'unknown';
  }

  function emit(account: string, event: WebhookEvent): void {
    void Promise.resolve()
      .then(() => onEvent(account, event))
      .catch(() => {
        log.warn({ account, type: event.type }, 'Instagram webhook event publication failed');
      });
  }

  function parseDm(account: string, entryId: string | undefined, value: MessagingEvent): WebhookEvent {
    const outbound = isOutboundDm(value, entryId, bizIdToAccount);
    const ownAlias = outbound ? value.sender?.id : value.recipient?.id;
    const ownId = ownAlias && bizIdToAccount.get(ownAlias) === account
      ? ownIds?.get(account)
      : undefined;
    return dmEvent(value, outbound, ownId);
  }

  // Incoming webhook events (POST)
  // CONTRACT: http.instagram-connector.webhook.v1
  // Signature first (401/503 here, no 200 and no body logged); the handler below only sees verified bodies.
  router.post('/webhook', webhookSignatureGuard(secrets, { log }));

  router.post('/webhook', (req: Request, res: Response) => {
    const body = req.body;

    // Signature verified: answer Meta quickly
    res.sendStatus(200);

    if (body.object !== 'instagram') {
      logger.warn({ object: body.object }, 'Ignoring non-instagram webhook');
      return;
    }

    for (const entry of body.entry || []) {
      const account = resolveAccount(entry);
      logger.debug({ account, entryId: entry.id }, 'Routed webhook to account');

      // Instagram Messaging (DMs)
      for (const messaging of entry.messaging || []) {
        if (messaging.message) {
          const event = parseDm(account, entry.id, messaging);

          logger.info(
            { account, senderId: event.senderId, text: event.text?.substring(0, 50) },
            'DM received'
          );
          emit(account, event);
        }
      }

      // Instagram Changes (DMs, comments, mentions) — Business Login format
      for (const change of entry.changes || []) {
        // DMs come through `changes` with field=messages in the Business Login API
        if (change.field === 'messages') {
          const value = change.value || {};
          const event = parseDm(account, entry.id, value);
          logger.info(
            { account, senderId: event.senderId, text: event.text?.substring(0, 50) },
            'DM received (changes)'
          );
          emit(account, event);
          continue;
        }

        if (change.field === 'comments') {
          const event: WebhookEvent = {
            type: 'comment',
            senderId: change.value?.from?.id || '',
            senderUsername: change.value?.from?.username,
            mediaId: change.value?.media?.id,
            messageId: change.value?.id,
            text: change.value?.text,
            timestamp: new Date().toISOString(),
            raw: change.value,
          };
          logger.info(
            { account, username: event.senderUsername, text: event.text?.substring(0, 50) },
            'Comment received'
          );
          emit(account, event);
        }

        if (change.field === 'mentions') {
          const event: WebhookEvent = {
            type: 'mention',
            senderId: change.value?.from?.id || '',
            senderUsername: change.value?.from?.username,
            mediaId: change.value?.media_id,
            text: change.value?.comment_id ? 'comment mention' : 'caption mention',
            timestamp: new Date().toISOString(),
            raw: change.value,
          };
          logger.info({ account, username: event.senderUsername }, 'Mention received');
          emit(account, event);
        }

        if (change.field === 'story_insights' || change.field === 'story_mentions') {
          const event: WebhookEvent = {
            type: 'story_mention',
            senderId: change.value?.from?.id || '',
            senderUsername: change.value?.from?.username,
            mediaId: change.value?.media_id,
            text: 'story mention',
            timestamp: new Date().toISOString(),
            raw: change.value,
          };
          logger.info({ account, username: event.senderUsername }, 'Story mention received');
          emit(account, event);
        }
      }
    }
  });

  return router;
}
