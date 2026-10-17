#!/usr/bin/env node

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import https from 'https';

const TOKEN = process.env.TESULTS_API_TOKEN;
const READ_ONLY = process.env.TESULTS_READ_ONLY === 'true';
if (process.env.TESULTS_READ_ONLY !== undefined && !['true', 'false'].includes(process.env.TESULTS_READ_ONLY)) {
    throw new Error('TESULTS_READ_ONLY must be true or false');
}
const REPORTING_TOOLS = new Set([
    'tesults_get_targets', 'tesults_get_results', 'tesults_explain_run',
    'tesults_get_flaky_tests', 'tesults_get_regressions', 'tesults_what_changed', 'tesults_explain_case'
]);

if (!TOKEN) {
    process.stderr.write('TESULTS_API_TOKEN environment variable is required\n');
    process.exit(1);
}

function apiRequest(method, path, body) {
    return new Promise((resolve, reject) => {
        if (READ_ONLY && method !== 'GET') return reject(new Error('Read-only mode blocks this request'));
        const payload = body ? JSON.stringify(body) : undefined;
        const options = {
            hostname: 'www.tesults.com',
            path: path,
            method: method,
            headers: {
                'Authorization': 'Bearer ' + TOKEN,
                ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {})
            }
        };
        const req = https.request(options, (res) => {
            let data = '';
            let bytes = 0;
            res.setEncoding('utf8');
            res.on('data', chunk => {
                bytes += Buffer.byteLength(chunk);
                if (bytes > 10 * 1024 * 1024) {
                    req.destroy(new Error('API response too large. Request fewer runs or set cases to false.'));
                    return;
                }
                data += chunk;
            });
            res.on('error', () => reject(new Error('API response interrupted')));
            res.on('aborted', () => reject(new Error('API response interrupted')));
            res.on('end', () => {
                if (res.statusCode < 200 || res.statusCode >= 300) {
                    return reject(new Error('Tesults API returned HTTP ' + res.statusCode));
                }
                try { resolve(JSON.parse(data)); }
                catch (e) { reject(new Error('Failed to parse API response')); }
            });
        });
        const deadline = setTimeout(() => req.destroy(new Error('Tesults API request timed out')), 60000);
        req.on('close', () => clearTimeout(deadline));
        req.on('error', reject);
        if (payload) { req.write(payload); }
        req.end();
    });
}

function buildQuery(params) {
    const parts = [];
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null && value !== '') {
            parts.push(encodeURIComponent(key) + '=' + encodeURIComponent(value));
        }
    }
    return parts.length > 0 ? '?' + parts.join('&') : '';
}

function buildBody(params) {
    const body = {};
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null && value !== '') {
            body[key] = value;
        }
    }
    return Object.keys(body).length > 0 ? body : undefined;
}

function respond(result) {
    const code = result && result.data && result.data.code;
    const isError = Boolean(result && result.error) || (code !== undefined && Number(code) >= 400);
    return { ...(isError ? { isError: true } : {}), content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
}

const server = new McpServer({ name: 'tesults-mcp', version: '1.1.0' });

function registerTool(name, config, handler) {
    const readOnly = REPORTING_TOOLS.has(name);
    if (READ_ONLY && !readOnly) return;
    server.registerTool(name, {
        ...config,
        annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly }
    }, async args => {
        try { return await handler(args); }
        catch (error) {
            // Do not expose request objects, tokens or remote response bodies on errors.
            const message = error && /^(Tesults API returned HTTP \d{3}|Tesults API request timed out|API response too large\. Request fewer runs or set cases to false\.|Failed to parse API response|API response interrupted)$/.test(error.message)
                ? error.message : 'Unable to contact the Tesults API. Please try again.';
            return { isError: true, content: [{ type: 'text', text: message }] };
        }
    });
}

registerTool('tesults_get_targets', {
    description: 'List all targets (test jobs) in the Tesults project. Returns target ids and names needed by other tools.',
    inputSchema: {
        limit: z.string().optional().describe('Maximum number of targets to return'),
        cursor: z.string().optional().describe('Pagination cursor from a previous response')
    }
}, async (args) => {
    const result = await apiRequest('GET', '/api/targets' + buildQuery({ limit: args.limit, cursor: args.cursor }));
    return respond(result);
});

registerTool('tesults_create_target', {
    description: 'Create a new target (test job) in the Tesults project. Returns the created target and its API token.',
    inputSchema: {
        name: z.string().describe('Name for the new target'),
        description: z.string().optional().describe('Description of the target'),
        group: z.string().optional().describe('Group name to organise the target under')
    }
}, async (args) => {
    const result = await apiRequest('POST', '/api/targets', buildBody({ name: args.name, description: args.description, group: args.group }));
    return respond(result);
});

registerTool('tesults_update_target', {
    description: 'Update an existing target. Any combination of name, description, or group can be updated.',
    inputSchema: {
        target: z.string().describe('The target id to update'),
        name: z.string().optional().describe('New name for the target'),
        description: z.string().optional().describe('New description for the target'),
        group: z.string().optional().describe('New group for the target')
    }
}, async (args) => {
    const result = await apiRequest('POST', '/api/targets/' + encodeURIComponent(args.target), buildBody({ name: args.name, description: args.description, group: args.group }));
    return respond(result);
});

registerTool('tesults_delete_target', {
    description: 'Permanently delete a target and all its test results. This action cannot be undone.',
    inputSchema: {
        target: z.string().describe('The target id to delete')
    }
}, async (args) => {
    const result = await apiRequest('DELETE', '/api/targets/' + encodeURIComponent(args.target));
    return respond(result);
});

registerTool('tesults_regenerate_token', {
    description: 'Regenerate the API token for a target. The existing token will stop working immediately. Any CI/CD pipelines using the old token must be updated.',
    inputSchema: {
        target: z.string().describe('The target id for which to regenerate the token')
    }
}, async (args) => {
    const result = await apiRequest('POST', '/api/targets/' + encodeURIComponent(args.target) + '/regenerate_token');
    return respond(result);
});

registerTool('tesults_get_results', {
    description: 'Get test results for a target. Returns test runs with pass/fail counts and individual test cases.',
    inputSchema: {
        target: z.string().describe('The target id. Use tesults_get_targets to retrieve target ids.'),
        limit: z.string().optional().describe('Number of test runs to return. Defaults to 1 (latest run only).'),
        cursor: z.string().optional().describe('Pagination cursor from a previous response'),
        persistent: z.string().optional().describe('Set to "true" to include associated bugs and cost data'),
        analysis: z.string().optional().describe('Set to "true" to include flaky test indicators'),
        build: z.string().optional().describe('Filter by build name. Do not combine with run.'),
        run: z.string().optional().describe('Filter by run id. Do not combine with build.'),
        cases: z.string().optional().describe('Set to "false" to exclude individual test cases and return only run-level summary data')
    }
}, async (args) => {
    const result = await apiRequest('GET', '/api/results' + buildQuery({ target: args.target, limit: args.limit, cursor: args.cursor, persistent: args.persistent, analysis: args.analysis, build: args.build, run: args.run, cases: args.cases }));
    return respond(result);
});

registerTool('tesults_explain_run', {
    description: 'Get a plain-language explanation of a specific test run: summary, likely causes, non-passing count, and key failure patterns. Causes are hypotheses, not verified facts. Analysis covers at most 100 non-passing tests; check truncation metadata.',
    inputSchema: {
        target: z.string().describe('The target id'),
        run: z.string().describe('The run id. Use the created_time value returned by tesults_get_results as the run id.')
    }
}, async (args) => {
    const result = await apiRequest('GET', '/api/insights/explain-run' + buildQuery({ target: args.target, run: args.run }));
    return respond(result);
});

registerTool('tesults_get_flaky_tests', {
    description: 'Find inconsistent interpreted results across at most 10 recent runs in the requested range, including pass/unknown transitions. Returns failure rate and classification; an empty list is limited to this window, not proof of long-term stability.',
    inputSchema: {
        target: z.string().describe('The target id'),
        from: z.string().optional().describe('Start of time range as Unix milliseconds timestamp'),
        to: z.string().optional().describe('End of time range as Unix milliseconds timestamp')
    }
}, async (args) => {
    const result = await apiRequest('GET', '/api/insights/flaky-tests' + buildQuery({ target: args.target, from: args.from, to: args.to }));
    return respond(result);
});

registerTool('tesults_get_regressions', {
    description: 'Compare the latest run with its immediately preceding run. Distinguishes new failures from continuing failures. Not a comparison against the last passing run or a historical baseline.',
    inputSchema: {
        target: z.string().describe('The target id')
    }
}, async (args) => {
    const result = await apiRequest('GET', '/api/insights/regressions' + buildQuery({ target: args.target }));
    return respond(result);
});

registerTool('tesults_what_changed', {
    description: 'Compare a specific run against the previous run. Returns resolved failures, new failures, and continuing failures.',
    inputSchema: {
        target: z.string().describe('The target id'),
        run: z.string().describe('The run id to compare against its predecessor')
    }
}, async (args) => {
    const result = await apiRequest('GET', '/api/insights/what-changed' + buildQuery({ target: args.target, run: args.run }));
    return respond(result);
});

registerTool('tesults_explain_case', {
    description: 'Get stability classification, trend, patterns, and recommendations from a test case\'s recent history. This is not scoped to a historical selected run. Interpret conclusions within the returned runs_analyzed count.',
    inputSchema: {
        target: z.string().describe('The target id'),
        case: z.string().describe('The test case hash. Retrieve from the hash field in tesults_get_results or tesults_what_changed responses.')
    }
}, async (args) => {
    const result = await apiRequest('GET', '/api/insights/explain-case' + buildQuery({ target: args.target, case: args['case'] }));
    return respond(result);
});

const transport = new StdioServerTransport();
await server.connect(transport);
