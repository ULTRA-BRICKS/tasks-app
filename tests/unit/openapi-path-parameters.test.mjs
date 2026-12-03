import { test, expect } from 'bun:test';
import { generateOpenAPI } from '../../scripts/openapi.mjs';
import { TASK_CODE_PATTERN } from '../../packages/server/modules/linear-numbering/history.mjs';

const document = generateOpenAPI();

test('the task image preview declares both required path parameters', () => {
  const operation = document.paths['/v1/issues/{id}/imported-files/{fileId}/image'].get;
  expect(operation.parameters.filter((parameter) => parameter.in === 'path')).toEqual([
    {
      name: 'id',
      in: 'path',
      required: true,
      schema: { type: 'string' },
      description: 'Issue UUID or human-readable key, e.g. TKT-42',
    },
    {
      name: 'fileId',
      in: 'path',
      required: true,
      schema: { type: 'string', format: 'uuid' },
    },
  ]);
});

test('each operation declares every template placeholder exactly once', () => {
  for (const [path, operations] of Object.entries(document.paths)) {
    const names = [...new Set([...path.matchAll(/\{([^{}]+)\}/g)].map((match) => match[1]))];
    for (const operation of Object.values(operations)) {
      const parameters = operation.parameters.filter((parameter) => parameter.in === 'path');
      expect(parameters.map((parameter) => parameter.name).sort()).toEqual([...names].sort());
      expect(parameters.every((parameter) => parameter.required === true)).toBe(true);
    }
  }
});

test('existing identity and task-code path schemas retain their contract', () => {
  const identity =
    document.paths['/v1/task-references/linear/{organizationId}/{sourceId}'].get.parameters;
  for (const name of ['organizationId', 'sourceId']) {
    expect(identity.find((parameter) => parameter.name === name)).toEqual({
      name,
      in: 'path',
      required: true,
      schema: { type: 'string', format: 'uuid' },
    });
  }
  expect(document.paths['/v1/issues/pre-canonical/{code}'].get.parameters).toContainEqual({
    name: 'code',
    in: 'path',
    required: true,
    schema: { type: 'string', pattern: TASK_CODE_PATTERN },
    description: 'Task code as it was before canonical renumbering, e.g. UB-27',
  });
  expect(document.paths['/v1/documents/{id}'].get.parameters).toContainEqual({
    name: 'id',
    in: 'path',
    required: true,
    schema: { type: 'string' },
    description: 'Resource identifier',
  });
});
