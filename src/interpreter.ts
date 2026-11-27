import type { Program } from "./types.ts";
import { Op } from "./types.ts";

const DEFAULT_TAPE_SIZE = 65_536;
const BURST_THRESHOLD = 8;
const BYTE_MASK = 0xff;

export interface RuntimeOptions {
  tapeSize?: number;
  grow?: boolean;
  maxTapeSize?: number;
  input?: Uint8Array | string;
  maxSteps?: number;
  jit?: boolean;
  onOutputByte?: (byte: number) => void;
  onOutputBurst?: (byte: number, count: number) => void;
}

interface JitState {
  mem: Uint8Array;
  ptr: number;
  maxPtr: number;
  inputIndex: number;
  steps: number;
}

type JitRunner = (
  state: JitState,
  input: Uint8Array,
  grow: (index: number) => Uint8Array,
  emit: (byte: number) => void,
  outBurst: (byte: number, count: number) => void,
) => void;

const textEncoder = new TextEncoder();
const jitCache = new WeakMap<Program, JitRunner | null>();

function compileJit(program: Program): JitRunner | null {
  const cached = jitCache.get(program);
  if (cached !== undefined) {
    return cached;
  }

  const { op, a, b, length } = program;
  const body: Array<string> = [
    "let { mem, ptr, maxPtr, inputIndex, steps } = state;",
    "const leftErr = () => { throw new Error('Pointer moved left of tape'); };",
    "try {",
  ];

  for (let i = 0; i < length; i++) {
    const code = op[i];
    const arg = a[i] | 0;

    switch (code) {
      case Op.Move: {
        if (arg > 0) {
          body.push(
            `steps += 1; ptr += ${arg}; if (ptr > maxPtr) { if (ptr >= mem.length) mem = grow(ptr); maxPtr = ptr; }`,
          );
        } else {
          body.push(`steps += 1; ptr += ${arg}; if (ptr < 0) leftErr();`);
        }
        break;
      }
      case Op.Add: {
        body.push(`steps += 1; mem[ptr] = (mem[ptr] + ${arg}) & 255;`);
        break;
      }
      case Op.Clear: {
        body.push("steps += 1; mem[ptr] = 0;");
        break;
      }
      case Op.Set: {
        body.push(`steps += 1; mem[ptr] = ${arg & BYTE_MASK};`);
        break;
      }
      case Op.MulAdd: {
        const factor = b[i] | 0;
        const check =
          arg < 0
            ? "if (d < 0) leftErr();"
            : "if (d > maxPtr) { if (d >= mem.length) mem = grow(d); maxPtr = d; }";
        body.push(
          `steps += 1; { const v = mem[ptr]; if (v !== 0) { const d = ptr + ${arg}; ${check} mem[d] = (mem[d] + v * ${factor}) & 255; } }`,
        );
        break;
      }
      case Op.ScanR: {
        body.push(
          "steps += 1; while (mem[ptr] !== 0) { ptr += 1; if (ptr > maxPtr) { if (ptr >= mem.length) mem = grow(ptr); maxPtr = ptr; } }",
        );
        break;
      }
      case Op.ScanL: {
        body.push("steps += 1; while (mem[ptr] !== 0) { if (ptr === 0) leftErr(); ptr -= 1; }");
        break;
      }
      case Op.Out: {
        const count = arg >>> 0;
        if (count === 1) {
          body.push("steps += 1; emit(mem[ptr]);");
        } else {
          body.push(`steps += 1; outBurst(mem[ptr], ${count});`);
        }
        break;
      }
      case Op.In: {
        const count = arg >>> 0;
        if (count === 1) {
          body.push("steps += 1; mem[ptr] = inputIndex < input.length ? input[inputIndex++] : 0;");
        } else {
          body.push(
            `steps += 1; for (let k = 0; k < ${count}; k++) mem[ptr] = inputIndex < input.length ? input[inputIndex++] : 0;`,
          );
        }
        break;
      }
      case Op.JmpF: {
        body.push("steps += 1; if (mem[ptr] !== 0) { do {");
        break;
      }
      case Op.JmpB: {
        body.push("steps += 1; } while (mem[ptr] !== 0); } else { steps += 1; }");
        break;
      }
      default: {
        jitCache.set(program, null);
        return null;
      }
    }
  }

  body.push(
    "} finally { state.mem = mem; state.ptr = ptr; state.maxPtr = maxPtr; state.inputIndex = inputIndex; state.steps = steps; }",
  );

  try {
    const rawFn = new Function("state", "input", "grow", "emit", "outBurst", body.join("\n"));
    const fn: JitRunner = (state, input, grow, emit, outBurst) => {
      rawFn.call(undefined, state, input, grow, emit, outBurst);
    };
    jitCache.set(program, fn);
    return fn;
  } catch {
    jitCache.set(program, null);
    return null;
  }
}

export class Interpreter {
  private memory: Uint8Array;
  private ptr = 0;
  private maxPtr = 0;
  private ip = 0;
  private totalSteps = 0;
  private readonly input: Uint8Array;
  private inputIndex = 0;
  private readonly grow: boolean;
  private readonly maxTapeSize: number | undefined;
  private readonly maxSteps: number | undefined;
  private readonly jit: boolean;
  private readonly onOutputByte: ((byte: number) => void) | undefined;
  private readonly onOutputBurst: ((byte: number, count: number) => void) | undefined;

  constructor(
    private readonly program: Program,
    opts: RuntimeOptions = {},
  ) {
    const initial = Math.max(1, opts.tapeSize ?? DEFAULT_TAPE_SIZE);
    this.memory = new Uint8Array(initial);
    this.grow = opts.grow ?? true;
    this.maxTapeSize = opts.maxTapeSize;
    this.maxSteps = opts.maxSteps;
    this.jit = opts.jit ?? true;
    this.onOutputByte = opts.onOutputByte;
    this.onOutputBurst = opts.onOutputBurst;

    if (typeof opts.input === "string") {
      this.input = textEncoder.encode(opts.input);
    } else if (opts.input !== undefined) {
      this.input = opts.input;
    } else {
      this.input = new Uint8Array(0);
    }
  }

  get steps(): number {
    return this.totalSteps;
  }

  get cellsUsed(): number {
    return this.maxPtr + 1;
  }

  get pointer(): number {
    return this.ptr;
  }

  get tape(): Uint8Array {
    return this.memory;
  }

  run(): Uint8Array {
    const { op, a, b, length: progLen } = this.program;
    const {
      grow,
      maxTapeSize,
      maxSteps,
      input,
      onOutputByte: onOut,
      onOutputBurst: onBurst,
    } = this;

    let mem = this.memory;
    let ptr = this.ptr;
    let maxPtr = this.maxPtr;
    let ip = this.ip;
    let inputIndex = this.inputIndex;
    let steps = this.totalSteps;

    let collected = new Uint8Array(1024);
    let collectedLen = 0;

    const emit = (byte: number): void => {
      if (onOut) {
        onOut(byte & BYTE_MASK);
        return;
      }
      if (collectedLen >= collected.length) {
        const next = new Uint8Array(collected.length * 2);
        next.set(collected);
        collected = next;
      }
      collected[collectedLen++] = byte & BYTE_MASK;
    };

    const emitBurst = (val: number, count: number): void => {
      if (onBurst && count > BURST_THRESHOLD) {
        onBurst(val & BYTE_MASK, count);
      } else {
        for (let k = 0; k < count; k++) {
          emit(val);
        }
      }
    };

    const growTape = (index: number): Uint8Array => {
      if (!grow) {
        throw new Error(`Tape overflow at cell ${index}`);
      }
      let newLen = mem.length;
      while (newLen <= index) {
        newLen *= 2;
      }
      if (maxTapeSize !== undefined) {
        if (index >= maxTapeSize) {
          throw new Error(`Tape size exceeded hard cap: ${maxTapeSize}`);
        }
        if (newLen > maxTapeSize) {
          newLen = maxTapeSize;
        }
      }
      const next = new Uint8Array(newLen);
      next.set(mem);
      mem = next;
      this.memory = mem;
      return mem;
    };

    const ensureCapacity = (index: number): void => {
      if (index >= mem.length) {
        growTape(index);
      }
      if (index > maxPtr) {
        maxPtr = index;
      }
    };

    if (this.jit && maxSteps === undefined && ip === 0) {
      const jitFn = compileJit(this.program);
      if (jitFn !== null) {
        const state: JitState = { mem, ptr, maxPtr, inputIndex, steps };
        try {
          jitFn(state, input, growTape, emit, emitBurst);
          this.ip = progLen;
        } finally {
          this.memory = state.mem;
          this.ptr = state.ptr;
          this.maxPtr = state.maxPtr;
          this.inputIndex = state.inputIndex;
          this.totalSteps = state.steps;
        }
        return collected.subarray(0, collectedLen);
      }
    }

    try {
      while (ip < progLen) {
        if (maxSteps !== undefined && steps >= maxSteps) {
          throw new Error(`Step limit exceeded: ${maxSteps}`);
        }
        steps += 1;

        const code = op[ip];
        const arg = a[ip] | 0;

        switch (code) {
          case Op.Move: {
            const nxt = ptr + arg;
            if (nxt < 0) {
              throw new Error("Pointer moved left of tape");
            }
            ensureCapacity(nxt);
            ptr = nxt;
            ip += 1;
            break;
          }
          case Op.Add: {
            mem[ptr] = (mem[ptr] + arg) & BYTE_MASK;
            ip += 1;
            break;
          }
          case Op.Clear: {
            mem[ptr] = 0;
            ip += 1;
            break;
          }
          case Op.Set: {
            mem[ptr] = arg & BYTE_MASK;
            ip += 1;
            break;
          }
          case Op.MulAdd: {
            const v = mem[ptr];
            if (v !== 0) {
              const dest = ptr + arg;
              if (dest < 0) {
                throw new Error("Pointer moved left of tape");
              }
              ensureCapacity(dest);
              const factor = b[ip] | 0;
              mem[dest] = (mem[dest] + v * factor) & BYTE_MASK;
            }
            ip += 1;
            break;
          }
          case Op.ScanR: {
            while (mem[ptr] !== 0) {
              ptr += 1;
              ensureCapacity(ptr);
            }
            ip += 1;
            break;
          }
          case Op.ScanL: {
            while (mem[ptr] !== 0) {
              if (ptr === 0) {
                throw new Error("Pointer moved left of tape");
              }
              ptr -= 1;
            }
            ip += 1;
            break;
          }
          case Op.Out: {
            emitBurst(mem[ptr], arg >>> 0);
            ip += 1;
            break;
          }
          case Op.In: {
            const count = arg >>> 0;
            for (let k = 0; k < count; k++) {
              mem[ptr] = inputIndex < input.length ? input[inputIndex++] : 0;
            }
            ip += 1;
            break;
          }
          case Op.JmpF: {
            ip = mem[ptr] === 0 ? arg : ip + 1;
            break;
          }
          case Op.JmpB: {
            ip = mem[ptr] !== 0 ? arg : ip + 1;
            break;
          }
          default: {
            throw new Error(`Unknown opcode ${code} at ip=${ip}`);
          }
        }
      }
    } finally {
      this.ptr = ptr;
      this.maxPtr = maxPtr;
      this.ip = ip;
      this.inputIndex = inputIndex;
      this.totalSteps = steps;
      this.memory = mem;
    }

    return collected.subarray(0, collectedLen);
  }
}
