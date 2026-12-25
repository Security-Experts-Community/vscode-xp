# VSCode-XP MCP skill

By default, the MCP server sends a short guide in the `instructions` field of its `initialize` response. Clients that support MCP resources can request `xp://docs/SKILL.md`, `xp://docs/TOOLS.md`, `xp://docs/ARCHITECTURE.md` and `xp://docs/TROUBLESHOOTING.md`. To disable the guide and documentation, set `"xpConfig.mcp.instructionsEnabled": false` and reconnect the client.

If you also want a local copy of the skill, copy the entire `xp-mcp-server` directory to your agent's skill directory. The extension leaves that directory untouched.

The skill includes a read-only smoke script under `scripts`.

Start at [SKILL.md](SKILL.md). Connection and read-only smoke checks: [TROUBLESHOOTING.md](TROUBLESHOOTING.md). Live tool schemas take precedence over [TOOLS.md](TOOLS.md).
