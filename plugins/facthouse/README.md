# Facthouse

Neuroscience-inspired memory that learns your facts as they evolve, across your AI agents.

Cursor plugin and Claude Code plugin for the local `@facthouse/mcp` server. Grok Build reads the Claude Code manifest. This version has no hook.

## Requirements

Node.js 22.16+ or 24+.

## Network

The client starts the server with `npx` and the package pin in `mcp.json` (Cursor) and `.mcp.json` (Claude Code). Those two files are the same document. The only network use is npm fetching the package.

## Store

The default directory is `~/.facthouse`. The record store is `memory.db` in that directory. Set `FACTHOUSE_DATA` to an absolute path and the server uses that directory.

The first time the server starts, it creates the directory and an empty record store. You can save a fact and search for it with no `facthouse init`.

`facthouse init` is how you copy existing chats in. Run it in a terminal and pick Cursor.

## Privacy

The store is a SQLite file on your computer. Facthouse does not upload the database or the facts in it.

## Install to try locally

Copy this directory to `~/.cursor/plugins/local/facthouse` and restart Cursor.

Claude Code, from this repository's marketplace:

```
/plugin install facthouse --marketplace gordonkjlee/facthouse
```

Claude Code can also load this directory with `--plugin-dir`.

## Skills

- `facthouse-start` runs on first contact with a project, or when you ask to index, learn, or set up memory. It skips facts this project already has.
- `facthouse-save` runs when you say remember, save this, or don't forget, and after a hard fix, a decision, a convention, or a preference.
- `facthouse-search` runs when you ask about previous work, past bugs, decisions, people, projects, or last time.

The Cursor rule in `rules/facthouse.mdc` is always on. Its text is the same as the Cursor Directory rules field: follow the server's instructions, use these skills to save and search, and without them call `search_knowledge`, `get_entity`, and `capture_fact`.
