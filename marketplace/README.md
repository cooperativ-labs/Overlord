# Cooperativ Plugins

The Cooperativ Plugins catalog in this repository has no plugins. See the
[Overlord ecosystem marketplace](https://github.com/cooperativ-labs/overlord-marketplace#readme)
for its catalog and installation instructions.

Overlord is not distributed here. Its Codex plugin calls the `ovld` CLI, so
install it with `ovld agent-setup codex`, which also sets up the Codex
permission rules and workspace profile that a marketplace install would skip.

## Add or update a plugin

Put a complete OpenAI-compatible plugin package in `plugins/<plugin-name>/`,
then add an entry to `.agents/plugins/marketplace.json` with a `./`-relative
source path, installation policy, authentication policy, and category. Each
package should include its manifest and all files it needs at runtime.

Refresh packages through pull requests from their owning projects when they
release a new version, and update the catalog in the same change. Do not
include credentials, owner keys, or meeting data.
