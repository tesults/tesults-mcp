import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { z } from 'zod';

// Actual registrations and handlers, synthetic transport only.
const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
    .replace(/^import .*;\n/gm, '')
    .replace('await server.connect(transport);', 'server.connect(transport);');

function setup(mode, options = {}) {
    const tools = new Map();
    const requests = [];
    let deadline;
    let cleared = false;
    class McpServer {
        registerTool(name, config, handler) { tools.set(name, { config, handler }); }
        connect() {}
    }
    const https = { request(requestOptions, callback) {
        requests.push(requestOptions);
        const req = new EventEmitter();
        req.write = () => {};
        req.destroy = err => { req.emit('error', err); req.emit('close'); };
        req.end = () => queueMicrotask(() => {
            if (options.timeout) return deadline();
            if (options.error) return req.destroy(new Error('Sensitive transport details'));
            const res = new EventEmitter();
            res.statusCode = options.status || 200;
            res.setEncoding = () => {};
            callback(res);
            if (options.aborted) res.emit('aborted');
            else {
                res.emit('data', options.body || '{"data":{"code":200}}');
                res.emit('end');
            }
            req.emit('close');
        });
        return req;
    } };
    vm.runInNewContext(source, {
        McpServer, StdioServerTransport: class {}, z, https, Buffer,
        setTimeout: fn => { deadline = fn; return 1; },
        clearTimeout: () => { cleared = true; },
        process: { env: { TESULTS_API_TOKEN: 'synthetic-token', ...(mode === undefined ? {} : { TESULTS_READ_ONLY: mode }) } }
    });
    return { tools, requests, cleared: () => cleared };
}

test('reporting mode exposes exactly seven reporting tools, no mutation tools', () => {
    const { tools } = setup('true');
    assert.equal(tools.size, 7);
    for (const name of ['tesults_create_target', 'tesults_update_target', 'tesults_delete_target', 'tesults_regenerate_token']) assert.equal(tools.has(name), false);
    for (const tool of tools.values()) assert.equal(tool.config.annotations.readOnlyHint, true);
});
test('existing configurations retain all tools with risk annotations', () => {
    for (const mode of [undefined, 'false']) {
        const { tools } = setup(mode);
        assert.equal(tools.size, 11);
        assert.equal(tools.get('tesults_delete_target').config.annotations.destructiveHint, true);
        assert.equal(tools.get('tesults_delete_target').config.annotations.readOnlyHint, false);
    }
});
test('misspelled read-only setting fails rather than enabling writes silently', () => {
    assert.throws(() => setup('TRUE'), /must be true or false/);
});
test('every reporting tool uses GET and succeeds on a synthetic response', async () => {
    const f = setup('true');
    for (const tool of f.tools.values()) {
        const result = await tool.handler({ target: '1', run: '2', case: 'hash' });
        assert.notEqual(result.isError, true);
    }
    assert.equal(f.requests.length, 7);
    assert.ok(f.requests.every(req => req.method === 'GET'));
    assert.ok(f.cleared());
});
test('HTTP errors, response errors, invalid JSON and transport failures are tool errors', async () => {
    for (const options of [{ status: 401 }, { status: 429 }, { status: 500 }, { body: '{' }, { body: '{"data":{"code":400}}' }, { aborted: true }, { error: true }, { timeout: true }]) {
        const f = setup('true', options);
        const result = await f.tools.get('tesults_get_targets').handler({});
        assert.equal(result.isError, true);
        assert.doesNotMatch(result.content[0].text, /synthetic-token|Sensitive transport details/);
        assert.ok(f.cleared());
    }
});
test('oversized responses are rejected', async () => {
    const f = setup('true', { body: 'x'.repeat(10 * 1024 * 1024 + 1) });
    const result = await f.tools.get('tesults_get_targets').handler({});
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /too large/);
});
test('target path values are encoded', async () => {
    const f = setup();
    await f.tools.get('tesults_update_target').handler({ target: 'a/b?c', name: 'Example' });
    assert.equal(f.requests[0].path, '/api/targets/a%2Fb%3Fc');
});
