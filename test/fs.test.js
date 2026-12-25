import { test } from 'node:test';
import { MemoryStore } from '../src/core/store-memory.js';
import { cases } from './fs-cases.js';

for (const [name, run] of Object.entries(cases)) test(name, () => run(new MemoryStore()));
