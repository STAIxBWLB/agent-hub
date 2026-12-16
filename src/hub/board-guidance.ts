// #1830 S7: the guidance methods of `Board`, moved whole. `Board` builds one `BoardGuidance` with the shared `BoardStore` and
// an explicit host (the callbacks the moved bodies reach), and keeps a one-line delegating member for each public method so call
// sites and signatures are unchanged. Writes still go through the store's `atomic`/`taskWrite`, so `Board` remains the only board writer.
import { GUIDANCE_VARIANT_LIMITS, GUIDANCE_PAGE_MAX_RECORDS, parseGuidanceVariantV1, parseGuidanceExperiment, parseGuidanceStoredRecord, validateGuidanceVariantV1, type GuidanceVariantV1, type GuidanceExperimentRecord, type GuidanceStoredRecord, type GuidanceWriteFence } from "./guidance-variants.ts";
import { ExecutionLinkError, EXECUTION_LINK_LIMITS, executionLinkActor, executionLinkInteger, executionLinkTurn, executionLinkId, executionLinkReferences, executionReferenceDigest, parseExecutionLinkInput, parseExecutionLinkRecord, type ExecutionLinkInput, type ExecutionLinkRecord, type ExecutionLinkFence } from "./execution-links.ts";
import { executionReferenceKey, EXECUTION_REFERENCE_LIMITS } from "./execution-reference.ts";
import { createHash } from "node:crypto";
import { USER } from "./envelope.ts";
import { EXECUTION_REFERENCE_SELECT, GUIDANCE_VARIANT_SELECT, parse } from "./board-types.ts";
import type { Task } from "./board-types.ts";
import type { BoardStore } from "./board-types.ts";
import type { Board } from "./board.ts";

/** What the moved methods call back into `Board` for: each member is the `Board` member of that name, unchanged. */
type BoardGuidanceHost = Pick<Board, "get" | "guidanceExperiment" | "guidanceVariants">;

export class BoardGuidance {
  constructor(private readonly store: BoardStore, private readonly host: BoardGuidanceHost) {}

  /** Fixed experiment scope; SQL bounds JSON before it reaches JavaScript. No caller may widen a page. */
  guidanceExperiment(projectKey: string, taskId: number, taskCreated: number, experimentId: string): GuidanceExperimentRecord | undefined {
    const row = this.store.db.query(`SELECT CASE WHEN typeof(baseline_json)='text' AND length(CAST(baseline_json AS BLOB))<=? THEN baseline_json END AS baseline
      FROM guidance_experiments WHERE project_id=? AND task_id=? AND task_created=? AND experiment_id=?`)
      .get(GUIDANCE_VARIANT_LIMITS.recordBytes, projectKey, taskId, taskCreated, experimentId) as { baseline: unknown } | null;
    if (!row) return undefined;
    if (typeof row.baseline !== "string") throw new Error("guidance experiment storage is invalid");
    const record = parseGuidanceExperiment({ projectKey, taskId, taskCreated, experimentId, baseline: JSON.parse(row.baseline) });
    if (JSON.stringify(record.baseline) !== row.baseline) throw new Error("guidance experiment storage is not canonical");
    return record;
  }

  guidanceVariants(projectKey: string, taskId: number, taskCreated: number, experimentId: string): GuidanceStoredRecord[] {
    const experiment = this.host.guidanceExperiment(projectKey, taskId, taskCreated, experimentId);
    const rows = this.store.db.query(`${GUIDANCE_VARIANT_SELECT} FROM guidance_variants
      WHERE project_id=? AND task_id=? AND task_created=? AND experiment_id=? ORDER BY guidance_variants.id LIMIT ?`)
      .all(GUIDANCE_VARIANT_LIMITS.recordBytes, projectKey, taskId, taskCreated, experimentId, GUIDANCE_VARIANT_LIMITS.variants + 1) as Record<string, unknown>[];
    if (rows.length > GUIDANCE_VARIANT_LIMITS.variants || rows.length && !experiment) throw new Error("guidance variant storage is invalid");
    return rows.map(row => this.guidanceVariantRow(row, experiment!));
  }

  private guidanceVariantRow(row: Record<string, unknown>, experiment: GuidanceExperimentRecord): GuidanceStoredRecord {
      if (row.valid_withdrawn_by !== 1 || row.valid_withdrawn_at !== 1 || typeof row.body !== "string" || createHash("sha256").update(row.body).digest("hex") !== row.body_sha256
        || (row.withdrawn_by === null) !== (row.withdrawn_at === null)) throw new Error("guidance variant storage is invalid");
      const record = parseGuidanceStoredRecord({ variant: JSON.parse(row.body), createdBy: row.created_by, createdAt: row.created_at,
        ...(row.withdrawn_by === null ? {} : { withdrawn: { by: row.withdrawn_by, at: row.withdrawn_at } }) });
      const value = record.variant;
      if (JSON.stringify(value) !== row.body || value.id !== row.id || value.projectKey !== experiment.projectKey || value.taskId !== experiment.taskId
        || value.taskCreated !== experiment.taskCreated || value.experimentId !== experiment.experimentId
        || JSON.stringify(value.baseline) !== JSON.stringify(experiment.baseline)) throw new Error("guidance variant binding is invalid");
      return record;
  }

  /** After Tasks admission only. The raw experiment id is never part of the public selector. */
  guidanceVariantLocation(projectKey: string, taskId: number, taskCreated: number, id: string): string | undefined {
    const rows = this.store.db.query(`SELECT CASE WHEN typeof(experiment_id)='text' AND length(CAST(experiment_id AS BLOB))<=? THEN experiment_id END AS experiment_id
      FROM guidance_variants INDEXED BY guidance_variant_task_id WHERE project_id=? AND task_id=? AND task_created=? AND id=? LIMIT 2`)
      .all(EXECUTION_REFERENCE_LIMITS.id, projectKey, taskId, taskCreated, id) as { experiment_id: unknown }[];
    if (rows.length > 1 || rows.some(row => typeof row.experiment_id !== "string")) throw new Error("guidance variant selection is ambiguous or unavailable");
    return rows[0]?.experiment_id as string | undefined;
  }

  /** One fixed keyset page: no OFFSET, task history, experiment-count cap or unbounded payload scan. */
  guidanceVariantPage(projectKey: string, taskId: number, taskCreated: number, after = ""): GuidanceStoredRecord[] {
    const rows = this.store.db.query(`${GUIDANCE_VARIANT_SELECT},CASE WHEN typeof(experiment_id)='text' AND length(CAST(experiment_id AS BLOB))<=${EXECUTION_REFERENCE_LIMITS.id} THEN experiment_id END AS experiment_id
      FROM guidance_variants INDEXED BY guidance_variant_task_id WHERE project_id=? AND task_id=? AND task_created=? AND guidance_variants.id>? ORDER BY guidance_variants.id LIMIT ?`)
      .all(GUIDANCE_VARIANT_LIMITS.recordBytes, projectKey, taskId, taskCreated, after, GUIDANCE_PAGE_MAX_RECORDS + 1) as Record<string, unknown>[];
    if (new Set(rows.map(row => row.id)).size !== rows.length) throw new Error("guidance variant selection is ambiguous");
    const experiments = new Map<string, GuidanceExperimentRecord>();
    return rows.map(row => {
      if (typeof row.experiment_id !== "string") throw new Error("guidance experiment scope is invalid");
      let experiment = experiments.get(row.experiment_id);
      if (!experiment) {
        experiment = this.host.guidanceExperiment(projectKey, taskId, taskCreated, row.experiment_id);
        if (!experiment) throw new Error("guidance experiment is unavailable");
        experiments.set(row.experiment_id, experiment);
      }
      return this.guidanceVariantRow(row, experiment);
    });
  }

  private guidanceWriteTask(fence: GuidanceWriteFence): Task {
    const task = this.host.get(fence.taskId);
    if (!executionLinkActor(fence.by) || !executionLinkInteger(fence.at) || !task || task.created !== fence.taskCreated
      || task.history.length !== fence.flowRevision || task.owner !== fence.owner || task.state !== fence.state || task.role !== fence.roleId
      || task.state === "approved" || task.state === "cancelled" || fence.by !== USER && (task.owner !== fence.by || task.state === "in_review")
      || task.signals.includes("pii") || task.signals.includes("pii_path")) throw new Error("guidance task binding changed");
    return task;
  }

  /** Tasks alone supplies current runtime/privacy/catalog authority; persisted facts are checked again inside this transaction. */
  recordGuidanceVariant(value: GuidanceVariantV1, fence: GuidanceWriteFence): { record: GuidanceStoredRecord; already: boolean } {
    const variant = parseGuidanceVariantV1(value);
    return this.store.atomic(() => {
      this.guidanceWriteTask(fence);
      if (variant.author !== fence.by || variant.taskId !== fence.taskId || variant.taskCreated !== fence.taskCreated
        || variant.flowRevision !== fence.flowRevision || variant.baseline.roleId !== fence.roleId) throw new Error("guidance task binding changed");
      const original = this.host.guidanceExperiment(variant.projectKey, variant.taskId, variant.taskCreated, variant.experimentId);
      const records = this.host.guidanceVariants(variant.projectKey, variant.taskId, variant.taskCreated, variant.experimentId);
      validateGuidanceVariantV1(variant, { projectKey: variant.projectKey, taskId: variant.taskId, taskCreated: variant.taskCreated,
        experimentId: variant.experimentId, flowRevision: fence.flowRevision, actor: fence.by, baseline: original?.baseline ?? variant.baseline,
        currentBaseline: { id: variant.baseline.roleId, layer: variant.baseline.layer, hash: variant.baseline.sha256 }, variantIds: records.map(item => item.variant.id) });
      const known = records.find(item => item.variant.id === variant.id);
      if (known) {
        if (JSON.stringify(known.variant) !== JSON.stringify(variant)) throw new Error("guidance variant id has changed content");
        return { record: known, already: true };
      }
      const body = JSON.stringify(variant), stored = parseGuidanceStoredRecord({ variant, createdBy: fence.by, createdAt: fence.at });
      if (!original) this.store.taskWrite(() => this.store.db.query("INSERT INTO guidance_experiments(project_id,task_id,task_created,experiment_id,baseline_json) VALUES(?,?,?,?,?)")
        .run(variant.projectKey, variant.taskId, variant.taskCreated, variant.experimentId, JSON.stringify(variant.baseline)));
      this.store.taskWrite(() => this.store.db.query(`INSERT INTO guidance_variants(project_id,task_id,task_created,experiment_id,id,body,body_sha256,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?)`)
        .run(variant.projectKey, variant.taskId, variant.taskCreated, variant.experimentId, variant.id, body, createHash("sha256").update(body).digest("hex"), fence.by, fence.at));
      return { record: stored, already: false };
    });
  }

  withdrawGuidanceVariant(projectKey: string, experimentId: string, id: string, fence: GuidanceWriteFence): { record: GuidanceStoredRecord; already: boolean } {
    return this.store.atomic(() => {
      this.guidanceWriteTask(fence);
      const record = this.host.guidanceVariants(projectKey, fence.taskId, fence.taskCreated, experimentId).find(item => item.variant.id === id);
      if (!record) throw new Error("guidance variant is unavailable");
      if (record.withdrawn) return { record, already: true };
      const next = parseGuidanceStoredRecord({ ...record, withdrawn: { by: fence.by, at: fence.at } });
      const result = this.store.taskWrite(() => this.store.db.query(`UPDATE guidance_variants SET withdrawn_by=?,withdrawn_at=?
        WHERE project_id=? AND task_id=? AND task_created=? AND experiment_id=? AND id=? AND withdrawn_by IS NULL AND withdrawn_at IS NULL`)
        .run(fence.by, fence.at, projectKey, fence.taskId, fence.taskCreated, experimentId, id));
      if (result.changes !== 1) throw new Error("guidance withdrawal binding changed");
      return { record: next, already: false };
    });
  }

  hasGuidanceVariants(): boolean {
    return (this.store.db.query("SELECT EXISTS(SELECT 1 FROM guidance_experiments) OR EXISTS(SELECT 1 FROM guidance_variants) AS present").get() as { present: number }).present === 1;
  }

  /** Recovery only. Normal reads always address one indexed experiment. */
  guidanceVariantsIntegrity(): { experiments: number; variants: number; digest: string } {
    try { return this.store.db.transaction(() => {
      const digest = createHash("sha256").update("agent-hub.guidance-variants/v1\n"); let experiments = 0, variants = 0;
      // ponytail: recovery streams O(historical experiments), with bounded row/page memory. If measured recovery cost warrants it,
      // upgrade to keyset pages plus a verification budget; a partial scan must never certify complete integrity.
      const statement = this.store.db.prepare(`SELECT CASE WHEN typeof(project_id)='text' AND length(CAST(project_id AS BLOB))<=${EXECUTION_REFERENCE_LIMITS.projectKey} THEN project_id END AS project_id,CASE WHEN typeof(task_id)='integer' THEN task_id END AS task_id,CASE WHEN typeof(task_created)='integer' THEN task_created END AS task_created,
        CASE WHEN typeof(experiment_id)='text' AND length(CAST(experiment_id AS BLOB))<=${EXECUTION_REFERENCE_LIMITS.id} THEN experiment_id END AS experiment_id FROM guidance_experiments ORDER BY project_id,task_id,task_created,experiment_id`);
      try {
        for (const row of statement.iterate() as Iterable<{ project_id: string; task_id: number; task_created: number; experiment_id: string }>) {
          if (typeof row.project_id !== "string" || typeof row.experiment_id !== "string" || !executionLinkInteger(row.task_id, 1) || !executionLinkInteger(row.task_created)) throw new Error("guidance experiment scope is invalid");
          const experiment = this.host.guidanceExperiment(row.project_id, row.task_id, row.task_created, row.experiment_id)!;
          const records = this.host.guidanceVariants(row.project_id, row.task_id, row.task_created, row.experiment_id);
          if (!records.length) throw new Error("guidance experiment is empty");
          digest.update(JSON.stringify(experiment)).update("\n"); experiments++;
          for (const record of records) { digest.update(JSON.stringify(record)).update("\n"); variants++; }
        }
      } finally { statement.finalize(); }
      const orphan = this.store.db.query(`SELECT EXISTS(SELECT 1 FROM guidance_variants AS v WHERE NOT EXISTS(SELECT 1 FROM guidance_experiments AS e
        WHERE e.project_id=v.project_id AND e.task_id=v.task_id AND e.task_created=v.task_created AND e.experiment_id=v.experiment_id)) AS present`).get() as { present: number };
      if (orphan.present) throw new Error("guidance variant experiment is unavailable");
      return { experiments, variants, digest: digest.digest("hex") };
    })(); }
    catch { throw new Error("guidance variant integrity is unavailable; inspect retained project state before retrying"); }
  }

  private executionReferenceRow(row: Record<string, unknown>): ExecutionLinkRecord {
    try {
      if (typeof row.from_json !== "string" || typeof row.reference_json !== "string") throw new Error();
      const record = parseExecutionLinkRecord({ id: row.id, projectKey: row.project_id, taskId: row.task_id, taskCreated: row.task_created,
        from: JSON.parse(row.from_json), reference: JSON.parse(row.reference_json), recordedBy: row.recorded_by, recordedAt: row.recorded_at,
        ...(row.turn === null ? { strength: "declared" } : { strength: "host-observed", turn: row.turn }) });
      if (executionReferenceKey(record.from) !== row.from_json || executionReferenceKey(record.reference) !== row.reference_json
        || executionReferenceDigest(record.from) !== row.from_sha256 || executionReferenceDigest(record.reference) !== row.reference_sha256) throw new Error();
      return record;
    } catch { throw new ExecutionLinkError("corrupt"); }
  }

  /** Tasks is the only writer; it additionally fences current private/observer/read-only context and exact from membership. */
  recordExecutionReference(projectKey: string, value: ExecutionLinkInput, fence: ExecutionLinkFence): { record: ExecutionLinkRecord; already: boolean } {
    const input = parseExecutionLinkInput(value), refs = executionLinkReferences(projectKey, input), id = executionLinkId(projectKey, input);
    if (!executionLinkActor(fence.by) || !executionLinkInteger(fence.at) || fence.turn !== undefined && !executionLinkTurn(fence.turn, fence.by)) throw new ExecutionLinkError("invalid");
    try {
      return this.store.atomic(() => {
        const task = this.host.get(input.taskId);
        if (!task || task.created !== input.taskCreated || task.history.length !== input.flowRevision
          || fence.by !== USER && task.owner !== fence.by && task.reviewer !== fence.by
          || task.signals.includes("pii") || task.signals.includes("pii_path")) throw new ExecutionLinkError("changed");
        // Fence precedes dedup: a private, stale or removed actor cannot replay an old authorization.
        const known = this.store.db.query(`${EXECUTION_REFERENCE_SELECT} WHERE id=?`).get(id) as Record<string, unknown> | null;
        if (known) {
          const record = this.executionReferenceRow(known);
          if (record.projectKey !== projectKey || record.taskId !== input.taskId || record.taskCreated !== input.taskCreated
            || executionReferenceKey(record.from) !== executionReferenceKey(refs.from) || executionReferenceKey(record.reference) !== executionReferenceKey(refs.reference)) throw new ExecutionLinkError("corrupt");
          return { record, already: true };
        }
        const count = this.store.db.query("SELECT COUNT(*) AS n FROM (SELECT 1 FROM execution_reference_links WHERE project_id=? AND task_id=? AND task_created=? LIMIT ?)")
          .get(projectKey, input.taskId, input.taskCreated, EXECUTION_LINK_LIMITS.read) as { n: number };
        if (count.n >= EXECUTION_LINK_LIMITS.perTask) throw new ExecutionLinkError("limit");
        this.store.taskWrite(() => this.store.db.query(`INSERT INTO execution_reference_links
          (id,project_id,task_id,task_created,from_json,from_sha256,reference_json,reference_sha256,recorded_by,recorded_at,turn) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
          .run(id, projectKey, input.taskId, input.taskCreated, executionReferenceKey(refs.from), executionReferenceDigest(refs.from),
            executionReferenceKey(refs.reference), executionReferenceDigest(refs.reference), fence.by, fence.at, fence.turn ?? null));
        return { record: parseExecutionLinkRecord({ id, projectKey, taskId: input.taskId, taskCreated: input.taskCreated,
          ...refs, ...(fence.turn === undefined ? { strength: "declared" } : { strength: "host-observed", turn: fence.turn }), recordedBy: fence.by, recordedAt: fence.at }), already: false };
      });
    } catch (error) { if (error instanceof ExecutionLinkError) throw error; throw new ExecutionLinkError("corrupt"); }
  }

  /** Metadata only, after Tasks source authorization. 65 is an overflow sentinel, never a truncated complete neighborhood. */
  executionReferences(projectKey: string, taskId: number, taskCreated: number, limit: number = EXECUTION_LINK_LIMITS.read): ExecutionLinkRecord[] {
    // Reuse the address boundary without looking up any source, task body or foreign producer.
    executionLinkReferences(projectKey, { taskId, taskCreated, flowRevision: 0, reference: { v: 1, tool: "ahub", projectKey, kind: "task", id: `${taskId}:${taskCreated}` } });
    if (!executionLinkInteger(limit, 1) || limit > EXECUTION_LINK_LIMITS.read) throw new ExecutionLinkError("invalid");
    try {
      return (this.store.db.query(`${EXECUTION_REFERENCE_SELECT} WHERE project_id=? AND task_id=? AND task_created=? ORDER BY id LIMIT ?`)
        .all(projectKey, taskId, taskCreated, limit) as Record<string, unknown>[]).map(row => this.executionReferenceRow(row));
    } catch { throw new ExecutionLinkError("corrupt"); }
  }

  hasExecutionReferences(): boolean {
    try { return (this.store.db.query("SELECT EXISTS(SELECT 1 FROM execution_reference_links) AS present").get() as { present: number }).present === 1; }
    catch { throw new ExecutionLinkError("corrupt"); }
  }

  hasExecutionReferenceTurns(): boolean {
    return !!this.store.db.query("SELECT 1 FROM execution_reference_links WHERE turn IS NOT NULL LIMIT 1").get();
  }

  /** Every persisted field, streamed without retaining all rows; reads never resolve references or mutate state. */
  executionReferencesIntegrity(): { count: number; digest: string } {
    try {
      return this.store.db.transaction(() => {
        const statement = this.store.db.prepare(`${EXECUTION_REFERENCE_SELECT} ORDER BY project_id,task_id,task_created,id`);
        const digest = createHash("sha256").update("agent-hub.execution-reference-links/v1\n");
        let count = 0, perTask = 0, priorScope: string | undefined;
        try {
          for (const row of statement.iterate() as Iterable<Record<string, unknown>>) {
            const record = this.executionReferenceRow(row), scope = JSON.stringify([record.projectKey, record.taskId, record.taskCreated]);
            if (scope !== priorScope) { priorScope = scope; perTask = 0; }
            if (++perTask > EXECUTION_LINK_LIMITS.perTask) throw new ExecutionLinkError("corrupt");
            const canonical = JSON.stringify(record);
            digest.update(String(Buffer.byteLength(canonical))).update(":").update(canonical).update("\n"); count++;
          }
        } finally { statement.finalize(); }
        return { count, digest: digest.digest("hex") };
      })();
    } catch { throw new ExecutionLinkError("corrupt"); }
  }
}
