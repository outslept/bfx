# bfx

minimal, high-performance brainfuck toolchain written in typescript.
includes a lexer, optimizing bytecode parser, disassembler, javascript jit compiler, bytecode vm, and cli.

## features

- **lexer & optimizing parser** - single-pass tokenization with `line:column` bracket diagnostics, run-length encoding, peephole merging, and loop folding
- **struct-of-arrays bytecode** - compact `Int32Array` instruction streams (`op`, `a`, `b`) for cache-friendly dispatch
- **superinstructions** - folds canonical brainfuck idioms into `Clear`, `Set`, `MulAdd`, `ScanL`, and `ScanR`
- **javascript jit compiler** - lowers optimized bytecode into native js functions cached per `Program`, with automatic fallback to the bytecode vm when step limits are active
- **elastic 8-bit tape** - starts at 65,536 unsigned byte cells (exceeding the classic 30,000-cell specification) and grows dynamically on demand
- **byte-oriented i/o** - raw byte output with burst buffering for repeated `.` instructions and automatic stdin/inline input handling
- **introspection & safety** - bytecode disassembler (`--disasm`), execution metrics (`--stats`), configurable step limits (`--max-steps`), and hard memory caps (`--max-tape-size`)

## usage

run a brainfuck source file (`.b` or `.bf`):

```bash
bfx fixtures/bench.b
```

run a program with inline input and print execution statistics:

```bash
bfx fixtures/hello.b -i h --stats
```

execute inline brainfuck code:

```bash
bfx -e ">+++++++++[<++++++++>-]<."
```

pipe source code or program input via `stdin`:

```bash
# read program source from stdin
echo '++++++++[>++++++++<-]>+.' | bfx -

# pipe program input to ',' instructions
printf 'Hello!\n' | bfx -e '>,[>,]<[<]>[.>]'
```

inspect compiled and optimized bytecode:

```bash
bfx --disasm -e "[-]+++[>++>+++<<-]>."
```

```text
0: Set 3
1: MulAdd 1 2
2: MulAdd 2 3
3: Clear
4: Move 1
5: Out 1
```

### cli options

```text
-e, --eval <code>        execute inline brainfuck source code
-i, --input <text>       provide input bytes for ',' instructions
    --disasm             print optimized bytecode and exit
    --stats              print execution metrics to stderr on completion
    --no-jit             disable js jit compilation and use bytecode vm
    --max-steps <n>      abort execution after <n> vm instructions
    --tape-size <n>      initial tape size in cells (default: 65536)
    --max-tape-size <n>  hard upper limit on tape size in cells
    --no-grow            disable dynamic tape auto-expansion
-h, --help               show help for the command
    --no-color           disable color output
-v, --version            print the cli version
```

## programmatic api

```ts
import { Interpreter, Lexer, Parser, disassemble } from "bfx";

const source = "++++++++[>++++[>++>+++>+++>+<<<<-]>+>+>->>+[<]<-]>>.>---.+++++++..+++.>>.<-.<.+++.------.--------.>>+.>++.";

const program = new Parser().parse(new Lexer(source));
console.log(disassemble(program));

const vm = new Interpreter(program);
const outputBytes = vm.run();

console.log(Buffer.from(outputBytes).toString("utf8")); // "Hello World!\n"
console.log({
  steps: vm.steps,
  cellsUsed: vm.cellsUsed,
  pointer: vm.pointer,
});
```

### runtime configuration

```ts
const vm = new Interpreter(program, {
  input: "h",              // string or Uint8Array for ',' instructions
  jit: true,               // compile to native JS when maxSteps is unset (default: true)
  grow: true,              // auto-expand tape on right-hand overflow (default: true)
  tapeSize: 65_536,        // initial tape capacity in bytes (default: 65536)
  maxTapeSize: 1_048_576,  // optional hard cap on tape expansion
  maxSteps: 10_000_000,    // optional instruction step limit (enforces VM mode)
  onOutputByte: (byte) => {
    process.stdout.write(Buffer.from([byte]));
  },
  onOutputBurst: (byte, count) => {
    process.stdout.write(Buffer.alloc(count, byte));
  },
});
```

### execution model & `bfx` semantics

- **tape** - an array of 8-bit unsigned cells (`0..255`), all initialized to `0`. `bfx` allocates `65,536` cells by default (more than double the historical `30,000` minimum) and doubles capacity automatically when the pointer moves right past the end of the tape.
- **pointer** - starts at cell `0` (the leftmost cell). moving left of cell `0` (`ptr < 0`) immediately raises a runtime error (`Pointer moved left of tape`).
- **arithmetic** - `+` and `-` wrap modulo 256 (`255 + 1 -> 0`, `0 - 1 -> 255`).
- **brackets & control flow** - `[` and `]` nest like standard parentheses. every `[` must match a corresponding `]`; unmatched brackets (such as `][` or `[+`) are rejected at parse time with exact `line:column` coordinates.
- **input / output** - `.` emits the low byte of the current cell. `,` reads one byte from the input stream into the current cell; on end-of-input (eof), `bfx` sets the cell to `0`.
- **comments** - any character other than `><+-.,[]` is ignored by the lexer and treated as a comment.

### instruction set

| command | c equivalent | description |
| :---: | :--- | :--- |
| `>` | `++ptr;` | move the data pointer one cell to the right |
| `<` | `--ptr;` | move the data pointer one cell to the left |
| `+` | `++*ptr;` | increment the byte at the data pointer (modulo 256) |
| `-` | `--*ptr;` | decrement the byte at the data pointer (modulo 256) |
| `.` | `putchar(*ptr);` | output the byte at the data pointer |
| `,` | `*ptr = getchar();` | read one byte of input into the cell at the data pointer (`0` on eof) |
| `[` | `while (*ptr) {` | if the byte at the data pointer is `0`, jump forward to the command after the matching `]` |
| `]` | `}` | if the byte at the data pointer is non-zero, jump back to the command after the matching `[` |

### common idioms & bytecode optimizations

brainfuck programs build higher-level operations out of small loops. `bfx` recognizes these patterns during parsing and compiles them directly into specialized bytecode instructions (`Op`):

| pattern | idiom | `bfx` bytecode | effect |
| :--- | :--- | :--- | :--- |
| `+++++` | run-length add | `Add 5` | `mem[ptr] = (mem[ptr] + 5) & 255` |
| `>>>>` / `<<<` | run-length move | `Move 4` / `Move -3` | `ptr += offset` |
| `[-]` or `[+]` | zero cell | `Clear` | `mem[ptr] = 0` |
| `[-]+++++` | constant assignment | `Set 5` | `mem[ptr] = 5` |
| `[>>+<<-]` | move / add value | `MulAdd 2 1`, `Clear` | `mem[ptr + 2] += mem[ptr]; mem[ptr] = 0` |
| `[>++>+++<<-]` | multiply & distribute | `MulAdd 1 2`, `MulAdd 2 3`, `Clear` | adds `mem[ptr] * k` to target offsets, then zeroes `mem[ptr]` |
| `[>]` / `[<]` | sentinel scan | `ScanR` / `ScanL` | advances `ptr` right or left until `mem[ptr] === 0` |

#### classic patterns in practice

- **non-destructive copy** (`x` at cell 0 to cell 1, using cell 2 as temporary storage):
  ```brainfuck
  [>+>+<<-]>>[<<+>>-]
  ```
- **stream cat** (read bytes until eof `0`, rewind to sentinel `0`, and print):
  ```brainfuck
  >,[>,]<[<]>[.>]
  ```
- **ascii generation via multiplication** (`9 * 8 = 72 -> 'H'`):
  ```brainfuck
  >+++++++++[<++++++++>-]<.
  ```
