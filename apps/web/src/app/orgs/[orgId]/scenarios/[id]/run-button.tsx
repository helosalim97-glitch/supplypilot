'use client';

import { useActionState } from 'react';
import { runScenario, type RunScenarioState } from '../actions';

const INITIAL: RunScenarioState = { message: null };

export function RunButton({
  orgId,
  scenarioId,
  version,
}: {
  orgId: string;
  scenarioId: string;
  version: number;
}) {
  const [state, formAction, pending] = useActionState(
    runScenario.bind(null, orgId, scenarioId, version),
    INITIAL,
  );
  return (
    <form action={formAction} aria-label={`Run version ${version}`}>
      <button type="submit" disabled={pending}>
        {pending ? 'Simulating…' : `Run v${version}`}
      </button>
      {state.message && (
        <p className="form-error" role="alert">
          {state.message}
        </p>
      )}
    </form>
  );
}
