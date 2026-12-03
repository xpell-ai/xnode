import { initializeEntityMutationWitnessV1, bindEntityMutationWitnessV1,
    ENTITY_MUTATION_WITNESS_RUNTIME_V1, type MutationInstallationV1, type MutationObservationV1,
    type MutationGuardV1, type MutationManifestV1, type MutationReplyV1, type MutationCommitV1,
    type MutationErrorCodeV1, type BoundEntityMutationWitnessV1 } from "../../../dist/index.js";

declare const manifest: MutationManifestV1;
declare const installation: MutationInstallationV1;
declare const observation: MutationObservationV1;
declare const guard: MutationGuardV1;
declare const bound: BoundEntityMutationWitnessV1;
const unavailable: false = ENTITY_MUTATION_WITNESS_RUNTIME_V1._available;
const initialized = initializeEntityMutationWitnessV1({ _manifest: manifest,
    _target: { _backend: "sqlite", _work_folder: "/synthetic" }, _authorize_empty_store: true });
const binding = bindEntityMutationWitnessV1({ _installation: installation, _manifest: manifest,
    _expected_generation: "00000000-0000-0000-0000-000000000001", _capacity_profile: "standard-v1",
    _effect_entities: [{ _entity: "effects", _write: true }] });
const page = bound.readNext({ _observation: observation });
const sealed = bound.seal({ _observation: observation, _capture_sha256: "a".repeat(64) });
// @ts-expect-error a serialized object cannot supply the private installation brand
const fakeInstallation: MutationInstallationV1 = {};
// @ts-expect-error observation and guard have distinct private brands
const fakeGuard: MutationGuardV1 = observation;
// @ts-expect-error a guard is not an observation
bound.readNext({ _observation: guard });
// @ts-expect-error no caller completeness or revision assertion belongs in readNext
bound.readNext({ _observation: observation, _complete: true });
// @ts-expect-error read bounds are readonly protocol declarations
bound._descriptor._read_profile._page_records = 200;
// @ts-expect-error the error vocabulary is closed
const arbitraryError: MutationErrorCodeV1 = "E_ENTITY_MUTATION_WITNESS_ARBITRARY";
function consume(reply: MutationReplyV1<MutationCommitV1>) {
    if (reply._ok) {
        const confirmed: "confirmed" = reply._result._witness._commit;
        const decimalRevision: string = reply._result._witness._commit_revision;
        return { confirmed, decimalRevision };
    }
    const effect: "none" | "aborted" | "unconfirmed" = reply._error._effect;
    return effect;
}
void [unavailable, initialized, binding, page, sealed, consume];
