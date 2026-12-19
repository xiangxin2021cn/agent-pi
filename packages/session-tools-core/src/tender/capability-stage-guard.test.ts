import { describe, expect, test } from 'bun:test';
import { assertCapabilityWriteAllowed, allowedCapabilitiesForStage } from './capability-stage-guard.ts';

describe('capability stage guard', () => {
  test('document analysis cannot write boq pricing', () => {
    expect(() => assertCapabilityWriteAllowed('tender-document-analysis', 'boq_five_step_pricing'))
      .toThrow(/not allowed during stage "tender-document-analysis"/);
  });

  test('allows document_analysis on analysis stage', () => {
    expect(() => assertCapabilityWriteAllowed('tender-document-analysis', 'document_analysis'))
      .not.toThrow();
  });

  test('document analysis cannot write boq reconciliation', () => {
    expect(() => assertCapabilityWriteAllowed('tender-document-analysis', 'boq_reconciliation'))
      .toThrow(/not allowed during stage "tender-document-analysis"/);
  });

  test('boq reconciliation stage only writes boq_reconciliation', () => {
    expect(() => assertCapabilityWriteAllowed('boq-reconciliation', 'boq_reconciliation'))
      .not.toThrow();
    expect(() => assertCapabilityWriteAllowed('boq-reconciliation', 'document_analysis'))
      .toThrow(/not allowed/);
  });

  test('legacy planning alias maps to planning allowlist', () => {
    expect(allowedCapabilitiesForStage('planning')).toContain('execution_plan');
    expect(() => assertCapabilityWriteAllowed('planning', 'boq_five_step_pricing'))
      .toThrow(/planning-and-submission/);
  });

  test('missing stageId does not block (runtime / non-tender)', () => {
    expect(() => assertCapabilityWriteAllowed(undefined, 'boq_five_step_pricing')).not.toThrow();
  });

  test('project-setup blocks all capability writes', () => {
    expect(() => assertCapabilityWriteAllowed('project-setup', 'document_analysis'))
      .toThrow(/not allowed/);
  });

  test('project-boundary-conditions allows only project_boundary', () => {
    expect(() => assertCapabilityWriteAllowed('project-boundary-conditions', 'project_boundary'))
      .not.toThrow();
    expect(() => assertCapabilityWriteAllowed('project-boundary-conditions', 'boq_five_step_pricing'))
      .toThrow(/not allowed/);
  });
});
