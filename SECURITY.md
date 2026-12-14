# Security policy

## Reporting a vulnerability

Please **do not** open a public issue for a security problem.

Report it privately through GitHub security advisories:

<https://github.com/chattes/you-need-a-better-budget/security/advisories/new>

Include:

- What the problem is and where it is (page, file, or request).
- Steps to reproduce it.
- What an attacker could do with it.

We will reply as soon as we can, confirm the problem, and agree on a fix and a disclosure date with you.

## Scope

In scope:

- The web app in this repository.
- The Docker image and its configuration.
- Handling of the SQLite database file.

Out of scope:

- Problems in your own copy of the app, unless the problem also exists in this repository.

## Known limits

- The server has no login yet. Keep it on `127.0.0.1` (the default). Do not publish its port to your network.
- `AUTH_REQUIRED=true` makes the server refuse to start until login is built.

## Supported versions

Only the latest release and the `main` branch get security fixes.