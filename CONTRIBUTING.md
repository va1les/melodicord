# Contributing

Start from dev/v2. Use Node.js 22.12 or later and install FFmpeg with ffprobe. Run `npm ci`, `npm run typecheck`, `npm test` and `npm pack --dry-run`. Tests use node:test, generated temporary audio and local fixtures. Test external services separately with public, authorized recordings. Mention the operating system, tool versions and any unavailable integrations in your pull request.

Use strict TypeScript, four spaces, single quotes and semicolons. Document public methods and avoid unnecessary dependencies. Never commit credentials, private URLs, recordings or generated build output.
