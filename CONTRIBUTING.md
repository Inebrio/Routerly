# Contributing to Routerly

Thank you for helping. Small contributions are welcome: a bug report, a fix in the docs, a test.

## Report a problem

Open an [issue](https://github.com/Inebrio/Routerly/issues/new/choose) and pick a template. Include:

- the Routerly version (`routerly --version`) and how you installed it (script, Docker, source);
- your OS;
- the steps to reproduce, what you expected and what happened;
- the error or the relevant log lines.

Remove API keys and router tokens before you paste anything. Security problems go to [SECURITY.md](SECURITY.md), not to public issues.

## Change code or docs

1. Fork the repository and branch from `develop`.
2. Install and check: `npm install`, `npm run build`, `npm test`, `npm run lint`.
3. Write a [conventional commit](docs/contributing/releasing.md#write-a-conventional-commit) (`feat:`, `fix:`, `docs:` …).
4. Open a pull request against `develop` and say what you changed and how you tested it.

Documentation lives in [docs/](docs) and is published at [doc.routerly.ai](https://doc.routerly.ai).

