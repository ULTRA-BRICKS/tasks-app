import { expect, test } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import {
  markTaskUnavailable,
  assertTaskAvailable,
  confirmTaskAvailable,
} from '../../src/shared/lib/task-availability';
test('a failed old task-code lookup cannot poison canonical UUID writes', () => {
  const client = new QueryClient();
  const oldCode = 'TKT-1',
    canonical = '0e123456-1234-1234-1234-123456789abc';
  markTaskUnavailable(client, oldCode);
  expect(() => assertTaskAvailable(client, oldCode)).toThrow('could not be confirmed');
  expect(() => assertTaskAvailable(client, canonical)).not.toThrow();
  markTaskUnavailable(client, canonical);
  expect(() => assertTaskAvailable(client, canonical)).toThrow('could not be confirmed');
  confirmTaskAvailable(client, canonical);
  expect(() => assertTaskAvailable(client, canonical)).not.toThrow();
  expect(() => assertTaskAvailable(client, oldCode)).toThrow();
  client.clear();
});
