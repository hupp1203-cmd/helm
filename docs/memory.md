# Memory

Cross-session memory system for persistent instructions, auto-memory, and glob-scoped rules.

## Memory Types

| Type | Scope | Purpose |
|------|-------|---------|
| Instruction | user/project | Persistent instructions loaded every session |
| Auto | project | Agent-learned facts (`correction`, `discovery`, `preference`, `debug_success`) |
| Rule | user/project | File-specific rules matched by glob patterns |

## Storage

```
~/.helm/memory/
├── user.md              # User-level instructions
└── rules/               # User-level glob rules

.helm/memory/
├── project.md           # Project-level instructions
├── auto.md              # Auto-memory (agent-written, atomic writes)
└── rules/
    ├── typescript.md    # Rules matched by glob
    └── python.md
```

## `MemoryStore`

```typescript
import { MemoryStore, detectAutoMemoryTriggers } from '@helm/memory';

const store = new MemoryStore({
  projectDir: '.helm/memory',
});

const result = store.load();
const instructions = store.getInstructionText();
const auto = store.getAutoText();
const rules = store.getRulesForFile('src/index.ts');
const matches = store.search('typescript');

store.writeAutoMemory({
  trigger: 'debug_success',
  content: 'Root cause was missing await; verified with pnpm test.',
});

const exported = store.exportAll();
store.importAll(exported);
store.clear('project'); // 'session' | 'project' | 'all'
```

- Writes to `auto.md` and `project.md` are atomic (write-temp-then-rename).
- `exportAll()` produces a lossless markdown export preserving scopes and rule metadata (`globs`, `description`).
- `search()` matches headings, rule descriptions, and body content (case-insensitive).

## CLI Flags

```bash
pnpm repl --no-memory
pnpm repl --no-auto-memory
```

## Slash Commands

```
/memory                       # Same as /memory list
/memory list                  # Show memory summary
/memory show                  # Display all loaded memory entries
/memory search <keyword>      # Search headings, descriptions, and content
/memory clear [session|project|all]
/memory export                # Export memory as lossless markdown
/memory import <markdown>     # Import markdown (supports multiline input)
```
