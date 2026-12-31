import { describe, expect, it } from 'vitest';
import { createDb } from './client.js';

describe('createDb', () => {
  it('survives a dropped idle connection instead of crashing the process', async () => {
    const { pool } = createDb('postgres://u:p@127.0.0.1:1/none');
    // An unhandled 'error' event on the pool throws (and kills the server in production).
    expect(() => pool.emit('error', new Error('Connection terminated unexpectedly'))).not.toThrow();
    await pool.end();
  });
});
