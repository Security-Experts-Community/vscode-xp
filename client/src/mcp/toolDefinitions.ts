import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { CallToolResult, ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types.js';
import { z } from './mcpRuntime.js';

import type { AgentServiceContainer } from '../agentApi/agentServiceContainer';
import { AgentError, toAgentError } from '../agentApi/contracts';
import type { ExplorerType } from '../views/contentTree/contentExplorerUi';

/** Tool names are part of the MCP contract; keep them stable. */
export const XP_MCP_TOOLS = [
  'xp_workspace_status',
  'xp_content_search',
  'xp_content_list',
  'xp_content_read',
  'xp_content_templates',
  'xp_tests_list',
  'xp_tests_read',
  'xp_tests_results',
  'xp_localization_read',
  'xp_localization_quick_check',
  'xp_tests_run',
  'xp_jobs_status',
  'xp_jobs_cancel',
  'xp_jobs_results',
  'xp_changes_discover',
  'xp_changes_diff',
  'xp_changes_check',
  'xp_relations_find',
  'xp_expectations_preview',
  'xp_expectations_apply',
  'xp_metadata_describe',
  'xp_metadata_read',
  'xp_metadata_preview',
  'xp_metadata_apply',
  'xp_localization_preview',
  'xp_localization_apply',
  'xp_table_read',
  'xp_table_preview',
  'xp_table_apply',
  'xp_regex_check',
  'xp_content_create_preview',
  'xp_content_create_apply',
  'xp_content_mutation_preview',
  'xp_content_mutation_apply',
  'xp_build',
  'xp_pipeline_run',
  'xp_package_export_preview',
  'xp_package_export_run',
  'xp_package_import_preview',
  'xp_package_import_apply',
  'xp_diagnostics_scan',
  'xp_baseline_capture',
  'xp_input_migration_preview',
  'xp_input_migration_apply',
  'xp_metadata_merge_preview',
  'xp_metadata_merge_apply',
  'xp_metadata_merge_stage',
  'xp_language_status',
  'xp_language_diagnostics',
  'xp_format_preview',
  'xp_environment_inspect',
  'xp_artifacts_read'
] as const;

type ToolResult = {
  content: { type: 'text'; text: string }[];
  structuredContent: Record<string, unknown>;
  isError?: boolean;
};
type ToolRequestContext = RequestHandlerExtra<ServerRequest, ServerNotification>;
type ToolInvocation = [args: unknown, extra: ToolRequestContext];

/**
 * Registers the XP tool catalog on a session server.
 *
 * Conventions:
 * - read-only tools carry readOnlyHint and never touch the SDK/KB;
 * - every domain failure comes back as an in-band `error` object with a
 *   stable code. Protocol-level errors are reserved for
 *   transport/infrastructure failures;
 * - tool annotations are hints, not an authorization check.
 */
export function registerXpTools(server: McpServer, container: AgentServiceContainer): void {
  // One lifecycle fence for every family, including synchronous tools and
  // foreground SDK previews. Preserve the existing in-band error contract.
  const register: McpServer['registerTool'] = server.registerTool.bind(server);
  server.registerTool = ((
    name: string,
    options: Parameters<typeof register>[1],
    handler: (...invocation: ToolInvocation) => CallToolResult | Promise<CallToolResult>
  ) => register(name, options, async (...received: [extra: ToolRequestContext] | ToolInvocation) => {
      // SDK callbacks without inputSchema receive only `extra`, not ({}, extra).
      const [args, extra] = (options.inputSchema === undefined ? [{}, received[0]] : received) as ToolInvocation;
      try {return await container.coordinator.run(() => handler(args, extra), extra?.signal);}
      catch (error) {return toolError(error);}
    })) as typeof server.registerTool;
  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

  server.registerTool(
    'xp_workspace_status',
    {
      title: 'XP workspace status',
      description:
        'Instance/root/product/toolchain readiness and capabilities of the XP extension. Read-only; never runs the SDK or scans the whole KB.',
      annotations: readOnly
    },
    withErrors(() => container.content.status())
  );

  server.registerTool(
    'xp_content_search',
    {
      title: 'Search XP content',
      description:
        'Search content owners by name, id or path substring, filtered by content kinds. Folder search matches the folder name itself. Read-only.',
      annotations: readOnly,
      inputSchema: {
        ...rootIdShape,
        query: z.string().optional().describe('Substring matched against name/id/path.'),
        types: z.array(z.enum(['normalization', 'correlation', 'enrichment', 'aggregation', 'macro', 'table'])).optional(),
        target: z.enum(['rules', 'folders']).optional().default('rules'),
        cursor: z.string().nullable().optional(),
        limit: z.number().int().positive().max(500).optional()
      }
    },
    withErrors((args) =>
      container.content.search({
        query: args.query,
        types: args.types as ExplorerType[] | undefined,
        target: args.target ?? 'rules',
        cursor: args.cursor ?? null,
        limit: args.limit,
        rootId: args.rootId
      })
    )
  );

  server.registerTool(
    'xp_content_list',
    {
      title: 'List XP content',
      description: 'List content owners page by page, optionally filtered by content kinds. Read-only.',
      annotations: readOnly,
      inputSchema: {
        ...rootIdShape,
        types: z.array(z.enum(['normalization', 'correlation', 'enrichment', 'aggregation', 'macro', 'table'])).optional(),
        cursor: z.string().nullable().optional(),
        limit: z.number().int().positive().max(500).optional()
      }
    },
    withErrors((args) =>
      container.content.search({
        types: args.types as ExplorerType[] | undefined,
        target: 'rules',
        cursor: args.cursor ?? null,
        limit: args.limit,
        rootId: args.rootId
      })
    )
  );

  server.registerTool(
    'xp_content_read',
    {
      title: 'Read XP content owner',
      description:
        'Read a content owner: bounded source text, type, related files (metadata, i18n, tests) with etags. Only saved files; no dirty editor state.',
      annotations: readOnly,
      inputSchema: {
        ...rootIdShape,
        path: z.string().describe('Owner source file or directory, relative to the KB root.')
      }
    },
    withErrors((args) => container.content.read({ path: args.path, rootId: args.rootId }))
  );

  server.registerTool(
    'xp_content_templates',
    {
      title: 'List shipped content templates',
      description: 'Shipped rule templates shipped with the extension (normalization/correlation/enrichment/aggregation). Read-only.',
      annotations: readOnly,
      inputSchema: {
        type: z.enum(['normalization', 'correlation', 'enrichment', 'aggregation'])
      }
    },
    withErrors((args) => Promise.resolve(container.content.templates(args.type)))
  );

  server.registerTool(
    'xp_tests_list',
    {
      title: 'List saved tests of an owner',
      description:
        'Saved test cases of one owner (norm_N.js / test_N.sc / test_conds_N.tc). Reads only this owner, never the whole KB. Read-only.',
      annotations: readOnly,
      inputSchema: {
        ...rootIdShape,
        path: z.string().describe('Owner source file or directory, relative to the KB root.'),
        kind: z.enum(['unit', 'integration']).optional()
      }
    },
    withErrors((args) => container.content.listTests({ path: args.path, rootId: args.rootId }, args.kind))
  );

  server.registerTool(
    'xp_tests_read',
    {
      title: 'Read a saved test case',
      description:
        'Read one saved test: bounded scenario/expectation text and raw input, with etags. Read-only.',
      annotations: readOnly,
      inputSchema: {
        ...rootIdShape,
        path: z.string().describe('Test file path (norm_N.js / test_N.sc / test_conds_N.tc), relative to the KB root.')
      }
    },
    withErrors((args) => container.content.readTest({ path: args.path, rootId: args.rootId }))
  );

  server.registerTool(
    'xp_tests_results',
    {
      title: 'List stored test results',
      description:
        'Latest stored results (one record per saved test) with optional filters; detailId loads one full record with presentation, trace and bounded actual events. Read-only.',
      annotations: readOnly,
      inputSchema: {
        ...rootIdShape,
        ownerPath: z.string().optional().describe('Filter by owner source path, relative to the KB root.'),
        status: z.enum(['passed', 'warning', 'failed', 'error', 'cancelled']).optional(),
        kind: z.enum(['normalization', 'correlation-unit', 'integration']).optional(),
        detailId: z.string().optional().describe('Result record id for the full detail.'),
        cursor: z.string().nullable().optional(),
        limit: z.number().int().positive().max(500).optional()
      }
    },
    withErrors((args) =>
      container.tests.results({
        rootId: args.rootId,
        ownerPath: args.ownerPath,
        status: args.status,
        kind: args.kind,
        detailId: args.detailId,
        cursor: args.cursor ?? null,
        limit: args.limit
      })
    )
  );

  server.registerTool(
    'xp_localization_read',
    {
      title: 'Read localization of an owner',
      description:
        'RU/EN descriptions, localization ids, criteria and i18n file contents with etags. Read-only.',
      annotations: readOnly,
      inputSchema: {
        ...rootIdShape,
        path: z.string().describe('Owner source file or directory, relative to the KB root.')
      }
    },
    withErrors((args) => container.localization.read({ path: args.path, rootId: args.rootId }))
  );

  server.registerTool(
    'xp_localization_quick_check',
    {
      title: 'Quick check a localization draft',
      description:
        'Pure draft validation (placeholders, criteria shape, prose style) via the extension quick-check seam. No SDK, no file reads, no writes.',
      annotations: readOnly,
      inputSchema: {
        draft: z.object({
          RuDescription: z.string(),
          EnDescription: z.string(),
          Criteria: z.array(z.string()),
          RuLocalizations: z.array(z.string()),
          EnLocalizations: z.array(z.string()),
          LocalizationIds: z.array(z.string())
        }),
        options: z
          .object({
            language: z.string().optional(),
            localizable: z.boolean().optional()
          })
          .optional()
      }
    },
    withErrors((args) =>
      Promise.resolve(
        container.localization.quickCheck({ draft: args.draft, options: args.options })
      )
    )
  );

  server.registerTool(
    'xp_tests_run',
    {
      title: 'Run saved tests of an owner',
      description:
        'Starts a background job running saved tests through the shared replay seam (same store and runtime queue as the UI). Only saved files participate; dirty editors are never saved silently. Returns a jobId: poll xp_jobs_status / xp_jobs_results. Assertion mismatches are results, not failures of the tool itself.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        ...rootIdShape,
        path: z.string().describe('Owner source file or directory, relative to the KB root.'),
        kind: z.enum(['unit', 'integration', 'all']).optional().default('all'),
        numbers: z.array(z.number().int().positive()).optional().describe('Exact saved test numbers to run.')
      }
    },
    // Request-level cancellation (MCP CancelledNotification) cancels the job
    // as long as the starting request is still alive.
    withErrors(async (args, extra) => {
      const started = await container.tests.runTests({
        target: { path: args.path, rootId: args.rootId },
        kind: args.kind ?? 'all',
        numbers: args.numbers
      });
      wireAbortToJobCancel(extra.signal, container, started.jobId);
      return started;
    })
  );

  server.registerTool(
    'xp_jobs_status',
    {
      title: 'Agent job status',
      description: 'Snapshot of one job or all jobs (state, phase, progress, counts, timings). Read-only.',
      annotations: readOnly,
      inputSchema: {
        jobId: z.string().optional()
      }
    },
    withErrors((args) => {
      if (args.jobId) {
        const job = container.jobs.get(args.jobId);
        if (!job) {
          throw new AgentError('INVALID_ARGUMENT', `Unknown job id: ${args.jobId}`);
        }
        return Promise.resolve(job.snapshot() as unknown as Record<string, unknown>);
      }
      return Promise.resolve({ jobs: container.jobs.list() });
    })
  );

  server.registerTool(
    'xp_jobs_cancel',
    {
      title: 'Cancel an agent job',
      description:
        'Requests cancellation of an active job. The job drains SDK processes and writers; already committed effects are reported in the final snapshot, not hidden.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        jobId: z.string()
      }
    },
    withErrors((args) => {
      const cancelled = container.jobs.cancel(args.jobId);
      if (!cancelled) {
        throw new AgentError('INVALID_ARGUMENT', `Job is unknown or already finished: ${args.jobId}`);
      }
      return Promise.resolve({ jobId: args.jobId, cancellationRequested: true });
    })
  );

  server.registerTool(
    'xp_jobs_results',
    {
      title: 'Agent job results',
      description: 'Structured result payload of a finished job (completed records, counts, presentations).',
      annotations: readOnly,
      inputSchema: {
        jobId: z.string()
      }
    },
    withErrors((args) => Promise.resolve(container.artifacts.attach(container.tests.jobResult(args.jobId) as Record<string, unknown>)))
  );

  registerChangesTools(server, container, readOnly);
  registerPlanTools(server, container, readOnly);
  registerAuthoringTools(server, container, readOnly);
  registerBuildTools(server, container, readOnly);
  registerDiagnosticsTools(server, container, readOnly);
  registerLanguageTools(server, container, readOnly);
}

function registerChangesTools(server: McpServer, container: AgentServiceContainer, readOnly: ToolAnnotations): void {
  server.registerTool(
    'xp_changes_discover',
    {
      title: 'Discover changed content',
      description:
        'Git-first change set (uncommitted / local MR / branch refs) with owner aggregation and semantic review. Format-only and relations-only changes are ignored reasons, not silent "no changes". No SDK.',
      annotations: readOnly,
      inputSchema: {
        ...rootIdShape,
        scope: z.enum(['uncommitted', 'local-mr', 'branch']),
        targetRef: z.string().optional().describe('MR/branch target ref, e.g. origin/master.'),
        sourceRef: z.string().optional().describe('Branch-mode source ref; defaults to HEAD.')
      }
    },
    withErrors((args) => container.changes.discover(args as never))
  );

  server.registerTool(
    'xp_changes_diff',
    {
      title: 'Diff a changed file',
      description: 'Structured file diff. Default: HEAD vs saved disk. Optional local-mr or branch scope uses the requested target/source without checkout. Read-only.',
      annotations: readOnly,
      inputSchema: {
        ...rootIdShape,
        file: z.string().describe('File path relative to the KB root.'),
        context: z.number().int().min(0).max(16).optional(),
        scope: z.enum(['uncommitted', 'local-mr', 'branch']).optional(),
        targetRef: z.string().optional(), sourceRef: z.string().optional()
      }
    },
    withErrors((args) => container.changes.diff({file: args.file, path: args.file, rootId: args.rootId, context: args.context, scope: args.scope, targetRef: args.targetRef, sourceRef: args.sourceRef}))
  );

  server.registerTool(
    'xp_changes_check',
    {
      title: 'Check changed content',
      description:
        'Starts a job checking changed owners (own tests / using dependents) through the shared membership+replay seams. Same store and fences as the UI check. ' +
        'Pass the scope/targetRef/sourceRef used for xp_changes_discover: local-mr tests the saved working tree against the merge base, branch tests an immutable source-branch snapshot (results in a separate store).',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        ...rootIdShape,
        scope: z.enum(['uncommitted', 'local-mr', 'branch']).optional().describe('Change set to check, as in xp_changes_discover; default uncommitted.'),
        targetRef: z.string().optional().describe('MR/branch target ref (required for local-mr and branch).'),
        sourceRef: z.string().optional().describe('Branch-scope source ref; defaults to HEAD.'),
        mode: z.enum(['own', 'using']),
        ids: z.array(z.string()).optional().describe('Owner ids from xp_changes_discover.'),
        paths: z.array(z.string()).optional().describe('Owner source paths relative to the KB root.'),
        structure: z.boolean().optional(),
        unit: z.boolean().optional(),
        integration: z.boolean().optional(),
        fingerprint: z.string().optional().describe('Fingerprint from xp_changes_discover.')
      }
    },
    withErrors((args) => container.changes.check(args as never))
  );

  server.registerTool(
    'xp_relations_find',
    {
      title: 'Find content relations',
      description:
        'Relations evidence graph: which objects may depend on a producer (origin/confidence/chain/evidence). A different question than affected tests.',
      annotations: readOnly,
      inputSchema: {
        ...rootIdShape,
        path: z.string().describe('Source file path relative to the KB root.'),
        kind: z.enum(['normalization', 'correlation', 'enrichment', 'aggregation', 'macro', 'table']).optional(),
        useDirtyOverride: z.boolean().optional().describe('Use open dirty buffers as exploration-only source overrides.')
      }
    },
    withErrors((args) =>
      container.changes.relations({
        path: args.path,
        rootId: args.rootId,
        ...(args.kind ? { kind: args.kind } : {}),
        ...(args.useDirtyOverride !== undefined ? { useDirtyOverride: args.useDirtyOverride } : {})
      })
    )
  );
}

function registerPlanTools(server: McpServer, container: AgentServiceContainer, readOnly: ToolAnnotations): void {
  server.registerTool(
    'xp_expectations_preview',
    {
      title: 'Preview expectation updates',
      description:
        'Builds the batch expectation-replacement plan from fresh failed test results. Only assertion failures with fresh actuals; raw/scenario structure is preserved. Returns an opaque planId.',
      annotations: readOnly,
      inputSchema: {
        ...rootIdShape,
        resultIds: z.array(z.string()).describe('Test result record ids from xp_tests_results.')
      }
    },
    withErrors((args) => container.expectations.preview(args as never))
  );

  server.registerTool(
    'xp_expectations_apply',
    {
      title: 'Apply expectation updates',
      description:
        'Applies explicitly selected changes from a preview through the guarded multi-file transaction (locks, staging, journal, rollback). Accepting expectations is not a test PASS; rerun to verify.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        ...rootIdShape,
        planId: z.string(),
        selectedIds: z.array(z.string()).describe('Change ids chosen from the preview.')
      }
    },
    withErrors(async (args) => container.artifacts.attach(await container.expectations.apply(args as never) as unknown as Record<string, unknown>))
  );
}

function registerAuthoringTools(server: McpServer, container: AgentServiceContainer, readOnly: ToolAnnotations): void {
  server.registerTool(
    'xp_metadata_describe',
    {
      title: 'Describe a metadata profile',
      description: 'Which metadata fields this owner type may edit; the profile is the owner type, not a shared form.',
      annotations: readOnly,
      inputSchema: { ...rootIdShape, path: z.string() }
    },
    withErrors((args) => container.metadata.describe({ path: args.path, rootId: args.rootId }))
  );

  server.registerTool(
    'xp_metadata_read',
    {
      title: 'Read metadata',
      description: 'Parsed metadata of an owner with an etag and its profile. Read-only.',
      annotations: readOnly,
      inputSchema: { ...rootIdShape, path: z.string() }
    },
    withErrors((args) => container.metadata.read({ path: args.path, rootId: args.rootId }))
  );

  server.registerTool(
    'xp_metadata_preview',
    {
      title: 'Preview a metadata patch',
      description:
        'Applies a profile-limited patch in memory and returns the diff and resulting YAML. Unknown fields and comments are preserved; no disk writes.',
      annotations: readOnly,
      inputSchema: {
        ...rootIdShape,
        path: z.string(),
        patch: z.record(z.string(), z.unknown())
      }
    },
    withErrors((args) => container.metadata.previewPatch({ path: args.path, rootId: args.rootId }, args.patch as Record<string, unknown>))
  );

  server.registerTool(
    'xp_metadata_apply',
    {
      title: 'Apply a metadata patch',
      description:
        'Guarded metadata save with an etag fence: an externally changed metainfo.yaml aborts instead of overwriting.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        ...rootIdShape,
        path: z.string(),
        patch: z.record(z.string(), z.unknown()),
        expectedEtag: z.string()
      }
    },
    withErrors((args) =>
      container.metadata.apply({ path: args.path, rootId: args.rootId, patch: args.patch as Record<string, unknown>, expectedEtag: args.expectedEtag })
    )
  );

  server.registerTool(
    'xp_localization_preview',
    {
      title: 'Preview a localization save',
      description:
        'Builds the exact multi-file writes (metainfo.yaml + i18n_ru/en.yaml) for a localization draft, with per-file diffs, combined etag and a quick check. No disk writes.',
      annotations: readOnly,
      inputSchema: {
        ...rootIdShape,
        path: z.string(),
        draft: localizationDraftShape
      }
    },
    withErrors((args) => container.localization.preview({ path: args.path, rootId: args.rootId }, args.draft as never))
  );

  server.registerTool(
    'xp_localization_apply',
    {
      title: 'Apply a localization save',
      description:
        'Guarded multi-file localization save with an etag fence over every target file; criteria, ids and both languages stay linked.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        ...rootIdShape,
        path: z.string(),
        draft: localizationDraftShape,
        expectedEtag: z.string()
      }
    },
    withErrors((args) =>
      container.localization.apply({ path: args.path, rootId: args.rootId, draft: args.draft as never, expectedEtag: args.expectedEtag })
    )
  );

  server.registerTool(
    'xp_table_read',
    {
      title: 'Read a tabular list',
      description: 'Structure, defaults, metadata and etag of a table; unsupported structures are reported, never silently trimmed.',
      annotations: readOnly,
      inputSchema: { ...rootIdShape, path: z.string() }
    },
    withErrors((args) => container.tables.read({ path: args.path, rootId: args.rootId }))
  );

  server.registerTool(
    'xp_table_preview',
    {
      title: 'Validate a table draft',
      description: 'Runs the full editor validation over a draft table view (name, sizes, columns, PK, defaults). No disk access.',
      annotations: readOnly,
      inputSchema: { ...rootIdShape, view: tableViewShape }
    },
    withErrors((args) =>
      Promise.resolve(container.tables.validateView(args.view as never)).then(() => ({ valid: true }))
    )
  );

  server.registerTool(
    'xp_table_apply',
    {
      title: 'Apply a table save',
      description:
        'Guarded table save through the staged directory transaction with digest re-checks; an etag mismatch aborts.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        ...rootIdShape,
        path: z.string().optional().describe('Existing table path (or directory).'),
        parentDirectory: z.string().optional().describe('Parent directory when creating a new table.'),
        view: tableViewShape,
        expectedEtag: z.string()
      }
    },
    withErrors((args) =>
      container.tables.apply({
        path: args.path ?? '.',
        rootId: args.rootId,
        view: args.view as never,
        expectedEtag: args.expectedEtag,
        ...(args.parentDirectory ? { parentDirectory: args.parentDirectory } : {})
      })
    )
  );

  server.registerTool(
    'xp_regex_check',
    {
      title: 'Check XP regexes',
      description:
        'Checks patterns against a sample with the real XP SDK regex engine (not JavaScript RegExp). Runtime-write job with the documented limits.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        patterns: z.array(z.string()).min(1).max(1000),
        sample: z.string().max(8192)
      }
    },
    withErrors((args) => Promise.resolve(container.tables.regexCheck({ patterns: args.patterns as string[], sample: args.sample })))
  );

  server.registerTool(
    'xp_content_create_preview',
    {
      title: 'Preview content creation',
      description:
        'Validates the name against the shared validator and lists the files/directories the creation would produce. No disk writes.',
      annotations: readOnly,
      inputSchema: {
        ...rootIdShape,
        parentDirectory: z.string(),
        type: z.enum(['package', 'normalization', 'correlation', 'enrichment', 'aggregation', 'macro', 'folder']),
        name: z.string(),
        template: z.string().optional()
      }
    },
    withErrors((args) => container.authoring.createPreview(args as never))
  );

  server.registerTool(
    'xp_content_create_apply',
    {
      title: 'Create content',
      description:
        'Creates a package, rule (from a shipped template), macro or folder through the guarded writers. KB-write.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        ...rootIdShape,
        parentDirectory: z.string(),
        type: z.enum(['package', 'normalization', 'correlation', 'enrichment', 'aggregation', 'macro', 'folder']),
        name: z.string(),
        template: z.string().optional()
      }
    },
    withErrors((args) => container.authoring.createApply(args as never))
  );

  server.registerTool(
    'xp_content_mutation_preview',
    {
      title: 'Preview a content mutation',
      description:
        'Preview of rename/copy/delete over an owner: affected files, name validation, copy stays correlation-only. No disk changes.',
      annotations: readOnly,
      inputSchema: {
        ...rootIdShape,
        path: z.string(),
        operation: z.enum(['rename', 'copy', 'delete']),
        newName: z.string().optional()
      }
    },
    withErrors((args) => container.authoring.mutationPreview(args as never))
  );

  server.registerTool(
    'xp_content_mutation_apply',
    {
      title: 'Apply a content mutation',
      description:
        'Rename/copy through the staged directory transaction or delete to the OS trash (never a forced recursive delete).',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        ...rootIdShape,
        path: z.string(),
        operation: z.enum(['rename', 'copy', 'delete']),
        newName: z.string().optional()
      }
    },
    withErrors((args) => container.authoring.mutationApply(args as never))
  );
}

function registerBuildTools(server: McpServer, container: AgentServiceContainer, readOnly: ToolAnnotations): void {
  server.registerTool(
    'xp_build',
    {
      title: 'Compile content',
      description:
        'SDK compilation job (all / normalizations / localizations / wld) mirroring the manifest build commands. Runtime-write: new SDK diagnostics, no source changes.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        ...rootIdShape,
        stage: z.enum(['all', 'normalizations', 'localizations', 'wld'])
      }
    },
    withErrors((args) => Promise.resolve(container.build.build({ rootId: args.rootId, stage: args.stage })))
  );

  server.registerTool(
    'xp_pipeline_run',
    {
      title: 'Run the full pipeline',
      description:
        'Normalize → enrich → correlate (+localize) over supplied raw events through the interactive pipeline seam. Stages, chain, warnings, notNormalized. Not a saved-test assertion.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        ...rootIdShape,
        correlationsPath: z.string().describe('Owner rule path that determines the content root.'),
        rawEvents: z.string().optional().describe('Raw events JSONL text (bounded).'),
        rawEventsFilePath: z.string().optional().describe('Path to an existing raw events file.'),
        includeLocalizations: z.boolean().optional()
      }
    },
    withErrors((args) =>
      Promise.resolve(
        container.build.pipelineRun({
          path: args.correlationsPath,
          rootId: args.rootId,
          correlationsPath: args.correlationsPath,
          ...(args.rawEvents !== undefined ? { rawEvents: args.rawEvents } : {}),
          ...(args.rawEventsFilePath !== undefined ? { rawEventsFilePath: args.rawEventsFilePath } : {}),
          ...(args.includeLocalizations !== undefined ? { includeLocalizations: args.includeLocalizations } : {})
        })
      )
    )
  );

  server.registerTool(
    'xp_package_export_preview',
    {
      title: 'Preview a package export',
      description: 'Validates the package, destination (outside the KB) and kbpack availability. Read-only.',
      annotations: readOnly,
      inputSchema: {
        ...rootIdShape,
        packagePath: z.string(),
        destination: z.string().describe('Destination .kb path outside the KB root.')
      }
    },
    withErrors((args) =>
      container.packaging.exportPreview({ path: args.packagePath, rootId: args.rootId, packagePath: args.packagePath, destination: args.destination })
    )
  );

  server.registerTool(
    'xp_package_export_run',
    {
      title: 'Export a package to .kb',
      description: 'Staging + kbpack pack + atomic destination publication. Runtime-write; no KB source changes.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        ...rootIdShape,
        packagePath: z.string(),
        destination: z.string()
      }
    },
    withErrors((args) =>
      Promise.resolve(
        container.packaging.exportRun({ path: args.packagePath, rootId: args.rootId, packagePath: args.packagePath, destination: args.destination })
      )
    )
  );

  server.registerTool(
    'xp_package_import_preview',
    {
      title: 'Preview a .kb import',
      description:
        'Unpacks to a scratch directory, validates the tree and returns created/replaced files with collisions. Collisions require explicit approval at apply.',
      annotations: readOnly,
      inputSchema: {
        ...rootIdShape,
        kbFilePath: z.string(),
        destinationDirectory: z.string().describe('Destination packages directory, relative to the KB root.')
      }
    },
    withErrors((args) =>
      container.packaging.importPreview({
        path: args.destinationDirectory,
        rootId: args.rootId,
        kbFilePath: args.kbFilePath,
        destinationDirectory: args.destinationDirectory
      })
    )
  );

  server.registerTool(
    'xp_package_import_apply',
    {
      title: 'Apply a .kb import',
      description:
        'Publishes the verified file set through the multi-file CAS transaction. Only preview-approved overwrites pass; unapproved collisions abort.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        ...rootIdShape,
        planId: z.string(),
        approveOverwrite: z.array(z.string()).optional().describe('Relative file paths whose replacement is approved.')
      }
    },
    withErrors((args) => container.packaging.importApply(args as never))
  );
}

function registerDiagnosticsTools(server: McpServer, container: AgentServiceContainer, readOnly: ToolAnnotations): void {
  server.registerTool(
    'xp_diagnostics_scan',
    {
      title: 'Repository diagnostics scan',
      description:
        'The legacy repository scan: wider inventory, findings, replays, impact, localization inspections, reportPath. Distinct from the targeted changes_check.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        ...rootIdShape,
        selectedPaths: z.array(z.string()).optional(),
        changedPaths: z.array(z.string()).optional(),
        runSdk: z.boolean().optional(),
        checkStructure: z.boolean().optional(),
        localizations: z.boolean().optional(),
        testKinds: z.array(z.enum(['normalization', 'correlation-unit', 'integration'])).optional(),
        testPaths: z.array(z.string()).optional(),
        exactTestSelection: z.boolean().optional()
      }
    },
    withErrors((args) => Promise.resolve(container.diagnostics.scan(args as never)))
  );

  server.registerTool(
    'xp_baseline_capture',
    {
      title: 'Capture an SDK baseline',
      description: 'Captures full producer events before changes, with toolchain fingerprint. Incomplete/cancelled baselines are refused.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        ...rootIdShape,
        paths: z.array(z.string()).describe('Producer source paths relative to the KB root.')
      }
    },
    withErrors((args) => Promise.resolve(container.diagnostics.baselineCapture({ rootId: args.rootId, paths: args.paths as string[] })))
  );

  server.registerTool(
    'xp_input_migration_preview',
    {
      title: 'Preview downstream input migration',
      description:
        'Scans current producer outputs, compares with the stored baseline and builds the verified migration plan for downstream scenario inputs. Not a Git merge.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        ...rootIdShape,
        paths: z.array(z.string())
      }
    },
    withErrors((args) => Promise.resolve(container.diagnostics.inputMigrationPreview({ rootId: args.rootId, paths: args.paths as string[] })))
  );

  server.registerTool(
    'xp_input_migration_apply',
    {
      title: 'Apply downstream input migration',
      description: 'Applies the verified migration plan (all-or-rollback with journal); consumer assertions are preserved.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        ...rootIdShape,
        planId: z.string()
      }
    },
    withErrors(async (args) => container.artifacts.attach(await container.diagnostics.inputMigrationApply({ planId: args.planId, rootId: args.rootId })))
  );

  server.registerTool(
    'xp_metadata_merge_preview',
    {
      title: 'Preview metadata conflict resolution',
      description:
        'Plans resolution of metainfo.yaml git conflict markers (ObjectId mappings only). Ambiguities need explicit choices; saving and staging stay separate.',
      annotations: readOnly,
      inputSchema: {
        ...rootIdShape,
        paths: z.array(z.string()).optional().describe('Explicit metainfo paths; omit to auto-discover conflicted files.')
      }
    },
    withErrors((args) => container.diagnostics.metadataMergePreview({ path: args.paths?.[0] ?? '.', rootId: args.rootId, ...(args.paths ? { paths: args.paths } : {}) }))
  );

  server.registerTool(
    'xp_metadata_merge_apply',
    {
      title: 'Apply metadata conflict resolution',
      description: 'CAS-saves the resolved metainfo files; a file changed since the preview aborts.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        ...rootIdShape,
        planId: z.string(),
        choices: z.record(z.string(), z.record(z.string(), z.array(z.string()))).optional()
      }
    },
    withErrors((args) => container.diagnostics.metadataMergeApply(args as never))
  );

  server.registerTool(
    'xp_metadata_merge_stage',
    {
      title: 'Stage merged metadata',
      description: 'Git-stages exactly the saved merged metainfo files (git add of verified files, never git add .). Git-write.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        ...rootIdShape,
        files: z.array(z.string()).describe('Saved metainfo paths relative to the KB root.')
      }
    },
    withErrors((args) => container.diagnostics.metadataMergeStage({ rootId: args.rootId, files: args.files as string[] }))
  );
}

function registerLanguageTools(server: McpServer, container: AgentServiceContainer, readOnly: ToolAnnotations): void {
  server.registerTool(
    'xp_language_status',
    {
      title: 'Language server status',
      description: 'LSP state and published schema (path + fingerprint). Read-only.',
      annotations: readOnly,
      inputSchema: {}
    },
    withErrors(() => Promise.resolve(container.language.status() as unknown as Record<string, unknown>))
  );

  server.registerTool(
    'xp_language_diagnostics',
    {
      title: 'Language diagnostics of a file',
      description:
        'Structured diagnostics (severity/range/message/source) of a saved file. An empty list during indexing is not a verified-clean verdict.',
      annotations: readOnly,
      inputSchema: { ...rootIdShape, file: z.string() }
    },
    withErrors((args) => container.language.diagnostics({ path: args.file, rootId: args.rootId, file: args.file }))
  );

  server.registerTool(
    'xp_format_preview',
    {
      title: 'Preview XP formatting',
      description: 'Runs the real formatter over the supplied text (temporary copy); the source file on disk is never written.',
      annotations: readOnly,
      inputSchema: {
        text: z.string(),
        language: z.enum(['xp', 'en', 'co', 'agr', 'flt']).optional()
      }
    },
    withErrors((args) => container.language.formatPreview({ text: args.text, ...(args.language ? { language: args.language } : {}) }))
  );

  server.registerTool(
    'xp_environment_inspect',
    {
      title: 'Inspect the environment',
      description:
        'Resolved product, KBT paths/version, execution mode, output and LSP settings. Read-only; environment mutations are a separately-permissioned family and are not exposed.',
      annotations: readOnly,
      inputSchema: {}
    },
    withErrors(() => Promise.resolve(container.environment.inspect() as unknown as Record<string, unknown>))
  );

  server.registerTool(
    'xp_artifacts_read',
    {
      title: 'Read a tool artifact',
      description: 'Bounded read of an artifact path previously reported by a tool result. Arbitrary filesystem reads are refused.',
      annotations: readOnly,
      inputSchema: {
        ref: z.string(),
        offset: z.number().int().min(0).optional()
      }
    },
    withErrors((args) => container.artifacts.read(args.ref, args.offset ?? 0))
  );
}

type ToolAnnotations = { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };

const rootIdShape = { rootId: z.string().optional().describe('Opaque root id from xp_workspace_status.') };

// Shared draft shapes (the same DTOs the editor forms send).
const localizationDraftShape = z.object({
  RuDescription: z.string(),
  EnDescription: z.string(),
  Criteria: z.array(z.string()),
  RuLocalizations: z.array(z.string()),
  EnLocalizations: z.array(z.string()),
  LocalizationIds: z.array(z.string())
});
const tableViewShape = z.object({
  name: z.string(),
  fillType: z.enum(['Registry', 'CorrelationRule', 'EnrichmentRule', 'AssetGrid']),
  type: z.number().optional(),
  ttl: z.number().optional(),
  maxSize: z.number().optional(),
  typicalSize: z.number().optional(),
  userCanEditContent: z.boolean().optional(),
  fields: z.array(z.record(z.string(), z.unknown())),
  metainfo: z.object({
    ruDescription: z.string(),
    enDescription: z.string(),
    objectId: z.string().optional()
  }),
  defaults: z.record(z.string(), z.unknown()).optional(),
  compositeKey: z.record(z.string(), z.unknown()).optional()
});

/** Wraps a handler: domain errors become in-band structured payloads. */
function withErrors<Args extends Record<string, unknown>>(
  handler: (args: Args, extra: { signal: AbortSignal }) => Promise<unknown> | unknown
): (args: Args, extra: { signal: AbortSignal }) => Promise<ToolResult> {
  return async (args: Args, extra: { signal: AbortSignal }) => {
    try {
      const payload = await handler(args, extra);
      // MCP structuredContent must be a record: arrays are wrapped.
      let body: Record<string, unknown>;
      if (payload === undefined || payload === null) {
        body = {};
      } else if (Array.isArray(payload)) {
        body = { items: payload, total: payload.length };
      } else if (typeof payload === 'object') {
        body = payload as Record<string, unknown>;
      } else {
        body = { value: payload };
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(body, null, 2) }],
        structuredContent: body
      };
    } catch (error) {
      return toolError(error);
    }
  };
}

function toolError(error: unknown): ToolResult {
  const body = {error: toAgentError(error).toJSON()};
  return {content: [{type: 'text', text: JSON.stringify(body, null, 2)}], structuredContent: body, isError: true};
}

/** A cancelled starting request cancels the job it started. */
function wireAbortToJobCancel(signal: AbortSignal, container: AgentServiceContainer, jobId: string): void {
  if (signal.aborted) {
    container.jobs.cancel(jobId);
    return;
  }
  signal.addEventListener(
    'abort',
    () => {
      container.jobs.cancel(jobId);
    },
    { once: true }
  );
}
