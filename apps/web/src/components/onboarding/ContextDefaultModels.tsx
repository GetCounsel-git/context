/** Setup's page for the models the main chat and its workers run on, filled in with the best ones. */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import { CONTEXT_COORDINATOR_MODELS } from "@t3tools/shared/contextCoordinatorModels";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { presetModelSelection, recommendContextModels } from "../chat/contextConnect.logic";
import { ContextModelPicker, useSaveContextModels } from "../chat/contextModels";
import { SetupScreen, type SetupStepProps } from "../chat/ContextSetupScreen";
import { Button, InlineButton } from "../ui/button";

const modelName = (
  providers: ReadonlyArray<ServerProvider>,
  { instanceId, model }: ModelSelection,
) =>
  providers
    .find((provider) => provider.instanceId === instanceId)
    ?.models.find((candidate) => candidate.slug === model)?.name ?? model;

function ModelRow({
  environmentId,
  providers,
  name,
  detail,
  selection,
  recommended,
  onChange,
}: {
  environmentId: EnvironmentId;
  providers: ReadonlyArray<ServerProvider>;
  name: string;
  detail: string;
  selection: ModelSelection;
  recommended: ModelSelection;
  onChange: (selection: ModelSelection) => void;
}) {
  const gt = useGT();
  return (
    <li className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 py-3.5">
      <div className="min-w-0 flex-1 basis-40">
        <p className="font-medium">{name}</p>
        <p className="text-xs text-pretty text-muted-foreground">{detail}</p>
      </div>
      <div className="flex flex-col items-end gap-1">
        <ContextModelPicker
          environmentId={environmentId}
          providers={providers}
          label={gt`Model for ${{ name }}`}
          selection={selection}
          onChange={onChange}
        />
        <p className="text-xs text-muted-foreground">
          {modelSelectionsEqual(selection, recommended) ? (
            <T>Recommended</T>
          ) : (
            <InlineButton tone="muted" onClick={() => onChange(recommended)}>
              {gt`Use recommended: ${{ model: modelName(providers, recommended) }}`}
            </InlineButton>
          )}
        </p>
      </div>
    </li>
  );
}

/** The models to run on. They come filled in, so there is nothing to skip when signed in. */
export function DefaultModelsStep({
  environmentId,
  options,
  running,
  onBack,
  onSignIn,
  onNext,
}: SetupStepProps) {
  const gt = useGT();
  const saved = useEnvironmentSettings(
    environmentId,
    (settings) => settings.coordinatorModelSelection,
  );
  const savedWorker = useEnvironmentSettings(
    environmentId,
    (settings) => settings.workerModelSelection,
  );
  const saveModels = useSaveContextModels();
  const [picked, setPicked] = useState<{ coordinator?: ModelSelection; worker?: ModelSelection }>(
    {},
  );
  const [saving, setSaving] = useState(false);
  const recommendation = recommendContextModels(options);
  if (recommendation === null) {
    return (
      <SetupScreen
        title={gt`Choose my models`}
        line={<T>Sign in first, so I have something to run on.</T>}
        onBack={onBack}
        onSkip={onNext}
        next={
          <Button size="sm-pill" variant="inverse" onClick={onSignIn}>
            <T>Sign in</T>
          </Button>
        }
      />
    );
  }

  const providers = options.map(({ provider }) => provider);
  // Apps are connected through the provider the main chat runs on, so a provider chosen on the
  // first page stays until the user changes it here.
  const coordinator =
    picked.coordinator ??
    saved ??
    (running && presetModelSelection(running.provider, CONTEXT_COORDINATOR_MODELS)) ??
    recommendation.coordinator;
  const worker = picked.worker ?? savedWorker ?? recommendation.worker;
  const best = modelName(providers, recommendation.coordinator);
  const { option } = recommendation;
  const line =
    option.service === "claude"
      ? gt`I recommend ${{ model: best }} for both. You can change this in Settings anytime.`
      : gt`Claude isn't connected, so I recommend ${{ model: best }} from ${{ provider: option.name }}. You can change this in Settings anytime.`;
  const next = async () => {
    setSaving(true);
    const ok = await saveModels(environmentId, {
      coordinatorModelSelection: coordinator,
      workerModelSelection: worker,
    });
    setSaving(false);
    if (ok) onNext();
  };

  return (
    <SetupScreen
      title={gt`Choose my models`}
      line={line}
      onBack={onBack}
      next={
        <Button size="sm-pill" variant="inverse" disabled={saving} onClick={() => void next()}>
          <T>Continue</T>
        </Button>
      }
    >
      <ul className="divide-y divide-border/60">
        <ModelRow
          environmentId={environmentId}
          providers={providers}
          name={gt`Main assistant`}
          detail={gt`Talks with you, plans, and hands off work.`}
          selection={coordinator}
          recommended={recommendation.coordinator}
          onChange={(selection) => setPicked((now) => ({ ...now, coordinator: selection }))}
        />
        <ModelRow
          environmentId={environmentId}
          providers={providers}
          name={gt`Workers`}
          detail={gt`Do the work that gets handed off, often several at once.`}
          selection={worker}
          recommended={recommendation.worker}
          onChange={(selection) => setPicked((now) => ({ ...now, worker: selection }))}
        />
      </ul>
    </SetupScreen>
  );
}
