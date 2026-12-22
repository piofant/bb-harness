---
name: conversation-fallback
description: Inspect or configure a connected BB logical conversation with automatic provider recovery.
---
Use `bb conversation-fallback list` or `status <thread-id>` for actual state. Global auto-enrollment is controlled by `bb plugin config claude-codex-fallback set autoEnrollClaude true`. An explicit per-chat disable takes precedence. Use `recover <thread-id>` after reviewing a blocked operation, or `disable <thread-id>` to stop future handoffs. Open the activeThreadId as an ordinary native BB thread. The active continuation inherits the previous chat title and location in the sidebar. Earlier chats are nested under it. The configuration panel is not a replacement chat UI. Never claim an original thread changed provider. Never delete original queued user rows automatically. Never disable another recovery plugin to force a handoff. Credential repair belongs to the provider's auth workflow.
