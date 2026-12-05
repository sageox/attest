# Changelog

## Unreleased

- **New:** the `tui` executor for Attest. It runs a terminal program in a real PTY and takes `start`, `type`, `press`, `waitFor`, `screen`, `resize` and `stop`.
- **Waits:** on screen text, on an OSC 7501 status (level or edge, as in `cli.waitFor`), or on a screen that stopped changing.
- **Program status:** answers the OSC 7501 feature query, so Claude Code reports its state. OSC 7577 resume declarations are verified with a per-program token and never run.
- **Screenshots:** drawn with Attest's own capturer, with the program's status as a chip and its token masked.
- **Backends:** node-pty when it loads, otherwise the system `script(1)`, which also works in a Linux guest.
