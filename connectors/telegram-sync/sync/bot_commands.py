"""Refresh stored bot commands during the account's existing history cycle."""
from __future__ import annotations

import logging

import asyncpg

from sync import db
from sync.connector_client import ConnectorClient

logger = logging.getLogger(__name__)


async def sync_bot_commands(
    connector: ConnectorClient,
    pool: asyncpg.Pool,
    dialog: dict,
) -> None:
    chat_id = str(dialog.get("id"))
    conv_id = db.account_key(f"tg_{chat_id}")
    commands = await connector.get_bot_commands(chat_id)
    incoming = {
        (str(c.get("bot") or ""), str(c["command"])): str(c.get("description") or "")
        for c in commands
        if c.get("command")
    }
    async with pool.acquire() as conn:
        async with conn.transaction():
            await conn.execute(
                "SELECT pg_advisory_xact_lock(hashtext('telegram_bot_commands'), hashtext($1))",
                conv_id,
            )
            current = await conn.fetch(
                "SELECT bot, command, description FROM telegram_bot_commands "
                "WHERE conversation_id = $1",
                conv_id,
            )
            if {(r["bot"], r["command"]): r["description"] for r in current} == incoming:
                return
            await conn.execute(
                "DELETE FROM telegram_bot_commands WHERE conversation_id = $1", conv_id
            )
            if incoming:
                await conn.executemany(
                    "INSERT INTO telegram_bot_commands (conversation_id, bot, command, description) "
                    "VALUES ($1, $2, $3, $4)",
                    [(conv_id, bot, command, description)
                     for (bot, command), description in incoming.items()],
                )
