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
store.clear('project'); // 'session' | 'project' | 'user' | 'all'
```

- Writes to `auto.md` and `project.md` are atomic (write-temp-then-rename), and `writeAutoMemory()` automatically deduplicates repeated entries (`normalizeAutoMemoryContent` / `isDuplicateAutoMemory`).
- Glob rule matching (`matchGlob`) uses a ReDoS-proof `O(N * M)` dynamic-programming matcher supporting `{a,b}` brace lists without breaking literal `{id}` path segments.
- `exportAll()` / `importAll()` perform a lossless round-trip preserving user/project scopes, headings, auto-memories, and rule metadata (`globs`, `description`), while remaining compatible with plain markdown imports.
- `search()` matches headings, rule descriptions, rule globs, and body content using safe literal case-insensitive matching.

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
