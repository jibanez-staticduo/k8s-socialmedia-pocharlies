"""sync_bot_commands against real PostgreSQL (DGX-1921).

Set TELEGRAM_SYNC_TEST_DATABASE_URL to run. Uses migration 047 in an isolated
schema and a fake connector.
"""
from __future__ import annotations

import asyncio
import os
from pathlib import Path
from uuid import uuid4

import asyncpg
import pytest

from fakes import Pool
from sync import bot_commands, db

DSN = os.environ.get("TELEGRAM_SYNC_TEST_DATABASE_URL")
needs_db = pytest.mark.skipif(not DSN, reason="TELEGRAM_SYNC_TEST_DATABASE_URL not set")

MIGRATION = (Path(__file__).resolve().parents[3] / "mcp-server/src/infrastructure/database/migrations"
             / "047_telegram_bot_commands.sql")


class FakeConnector:
    def __init__(self, commands):
        self.commands = commands
        self.calls = 0

    async def get_bot_commands(self, chat_id):
        self.calls += 1
        return self.commands


@needs_db
def test_replace_only_on_change_and_clears_when_bots_gone(monkeypatch):
    async def scenario():
        conn = await asyncpg.connect(DSN)
        schema = f"test_tg_commands_{uuid4().hex}"
        try:
            await conn.execute(f'CREATE SCHEMA "{schema}"')
            await conn.execute(f'SET search_path TO "{schema}"')
            await conn.execute(MIGRATION.read_text())
            await conn.execute(MIGRATION.read_text())
            monkeypatch.setattr(db, "ACCOUNT", "personal")
            pool = Pool(conn)
            dialog = {"id": -1001234567890, "name": "Grupo"}

            async def stored():
                rows = await conn.fetch(
                    "SELECT bot, command, description FROM telegram_bot_commands "
                    "WHERE conversation_id = 'tg_-1001234567890' ORDER BY bot, command"
                )
                return [(r["bot"], r["command"], r["description"]) for r in rows]

            cmds = [
                {"bot": "dgx_alarma_bot", "command": "alarma", "description": "Pone una alarma"},
                {"bot": "dgx_alarma_bot", "command": "ayuda", "description": ""},
            ]
            connector = FakeConnector(cmds)
            await bot_commands.sync_bot_commands(connector, pool, dialog)
            assert await stored() == [
                ("dgx_alarma_bot", "alarma", "Pone una alarma"),
                ("dgx_alarma_bot", "ayuda", ""),
            ]

            # Same set again → early return, synced_at untouched.
            before = await conn.fetchval("SELECT max(synced_at) FROM telegram_bot_commands")
            await bot_commands.sync_bot_commands(connector, pool, dialog)
            after = await conn.fetchval("SELECT max(synced_at) FROM telegram_bot_commands")
            assert before == after

            # Changed set → replaced wholesale.
            connector.commands = [{"bot": "otro_bot", "command": "start", "description": "Inicio"}]
            await bot_commands.sync_bot_commands(connector, pool, dialog)
            assert await stored() == [("otro_bot", "start", "Inicio")]

            # The same Telegram chat can have different visible commands in another account.
            monkeypatch.setattr(db, "ACCOUNT", "professional")
            connector.commands = [cmds[0], cmds[0]]
            await bot_commands.sync_bot_commands(connector, pool, dialog)
            monkeypatch.setattr(db, "ACCOUNT", "personal")

            # Bots gone -> only this account's commands are removed.
            connector.commands = []
            await bot_commands.sync_bot_commands(connector, pool, dialog)
            assert await stored() == []
            assert await conn.fetchval("SELECT conversation_id FROM telegram_bot_commands") == (
                "professional:tg_-1001234567890"
            )
        finally:
            await conn.execute(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE')
            await conn.close()

    asyncio.run(scenario())
