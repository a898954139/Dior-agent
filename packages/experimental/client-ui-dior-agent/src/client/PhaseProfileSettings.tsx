/** Per-phase provider profile and explicit verification editors. */

import { useEffect, useState, type ReactNode } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  DiorConfigureVerificationRequest,
  DiorControllerView,
  DiorPhaseId,
  DiorProviderProfileSnapshot,
  DiorUpdatePhaseProfileRequest,
  DiorVerificationSpec,
} from './controller-contract.ts'
import css from './PhaseProfileSettings.module.css'

/** Profile and verification mutation callbacks owned by the controller adapter. */
export interface PhaseProfileSettingsInjected {
  readonly onSaveProfile: (request: DiorUpdatePhaseProfileRequest) => void | Promise<void>
  readonly onSaveVerification: (request: DiorConfigureVerificationRequest) => void | Promise<void>
}

/** Complete settings editor props. */
export interface PhaseProfileSettingsProps extends PropsLocale<'dior-agent'>, PhaseProfileSettingsInjected {
  readonly view: DiorControllerView
  readonly expectedRevision: number
  readonly pending: boolean
}

interface ProfileDraft {
  readonly providerName: string
  readonly model: string
  readonly reasoningEffort: string
  readonly approvalPolicy: DiorProviderProfileSnapshot['approvalPolicy'] | ''
}

interface VerificationDraft {
  readonly workspacePath: string
  readonly worktreePath: string
  readonly repoIdentity: string
  readonly head: string
  readonly branch: string
}

function profileDraft(profile: DiorProviderProfileSnapshot): ProfileDraft {
  return {
    providerName: profile.providerName,
    model: profile.model,
    reasoningEffort: profile.reasoningEffort,
    approvalPolicy: profile.approvalPolicy ?? '',
  }
}

function verificationDraft(spec: DiorVerificationSpec | undefined): VerificationDraft {
  return {
    workspacePath: spec?.workspacePath ?? '',
    worktreePath: spec?.worktreePath ?? '',
    repoIdentity: spec?.expected.repoIdentity ?? '',
    head: spec?.expected.head ?? '',
    branch: spec?.expected.branch ?? '',
  }
}

function profileValue(
  draft: ProfileDraft,
  original: DiorProviderProfileSnapshot,
): DiorProviderProfileSnapshot {
  return {
    providerName: original.providerName,
    model: draft.model.trim(),
    reasoningEffort: draft.reasoningEffort.trim(),
    ...original.bounds === undefined ? {} : { bounds: structuredClone(original.bounds) },
    ...draft.approvalPolicy === undefined || draft.approvalPolicy === ''
      ? {}
      : { approvalPolicy: draft.approvalPolicy },
  }
}

function verificationValue(
  draft: VerificationDraft,
  previous: DiorVerificationSpec | undefined,
): DiorVerificationSpec {
  return {
    workspacePath: draft.workspacePath.trim(),
    worktreePath: draft.worktreePath.trim(),
    expected: {
      repoIdentity: draft.repoIdentity.trim(),
      head: draft.head.trim(),
      branch: draft.branch.trim() === '' ? null : draft.branch.trim(),
    },
    artifacts: previous?.artifacts ?? [],
  }
}

function Field({ label, value, onChange, placeholder, disabled = false }: {
  readonly label: string
  readonly value: string
  readonly onChange: (value: string) => void
  readonly placeholder?: string
  readonly disabled?: boolean
}): ReactNode {
  return (
    <label className={css.field}>
      <span>{label}</span>
      <input
        type="text"
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        onChange={(event) => { onChange(event.target.value) }}
      />
    </label>
  )
}

/** Render settings forms whose writes always carry the visible CAS revision. */
export function PhaseProfileSettings({
  view, expectedRevision, pending, onSaveProfile, onSaveVerification, t,
}: PhaseProfileSettingsProps): ReactNode {
  const firstPhase = view.phases[0]?.id ?? 'plan'
  const [selectedPhase, setSelectedPhase] = useState<DiorPhaseId>(firstPhase)
  const selectedProfile = view.profiles[selectedPhase]
  const profileEditable = selectedPhase !== 'host_verify'
  const [profile, setProfile] = useState<ProfileDraft>(() => profileDraft(selectedProfile))
  const [verification, setVerification] = useState<VerificationDraft>(() => verificationDraft(view.verification))
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    setSelectedPhase(current => view.phases.some(phase => phase.id === current)
      ? current
      : view.phases[0]?.id ?? 'plan')
    setVerification(verificationDraft(view.verification))
    setSaved(false)
  }, [view.id, view.revision, view.phases])

  useEffect(() => {
    const next = view.profiles[selectedPhase]
    setProfile(profileDraft(next))
    setSaved(false)
  }, [selectedPhase, view.revision, view.profiles, view.phases])

  const saveProfile = (): void => {
    /* v8 ignore next 2 -- the profile Save button is disabled under this identical condition; a disabled button receives no click. */
    if (!profileEditable || profile.providerName.trim() === ''
      || profile.model.trim() === '' || profile.reasoningEffort.trim() === '') return
    setSaved(false)
    void Promise.resolve(onSaveProfile({ expectedRevision, phase: selectedPhase, profile: profileValue(profile, selectedProfile) }))
      .then(() => { setSaved(true) }, () => { setSaved(false) })
  }

  const saveVerification = (): void => {
    /* v8 ignore next 2 -- the verification Save button is disabled under this identical condition; a disabled button receives no click. */
    if (verification.workspacePath.trim() === '' || verification.worktreePath.trim() === ''
      || verification.repoIdentity.trim() === '' || verification.head.trim() === '') return
    setSaved(false)
    void Promise.resolve(onSaveVerification({
      expectedRevision,
      verification: verificationValue(verification, view.verification),
    })).then(() => { setSaved(true) }, () => { setSaved(false) })
  }

  const profileReady = profile.providerName.trim() !== '' && profile.model.trim() !== '' && profile.reasoningEffort.trim() !== ''
  const verificationReady = verification.workspacePath.trim() !== '' && verification.worktreePath.trim() !== ''
    && verification.repoIdentity.trim() !== '' && verification.head.trim() !== ''

  return (
    <section className={css.root} aria-label={t('settings.title')}>
      <h2 className={css.title}>{t('settings.title')}</h2>
      <span className={css.revision}>{t('settings.expectedRevision', { revision: expectedRevision })}</span>
      <div className={css.section}>
        <h3>{t('settings.profileTitle')}</h3>
        <label className={css.field}>
          <span>{t('settings.phase')}</span>
          <select
            aria-label={t('settings.phase')}
            value={selectedPhase}
            onChange={(event) => { setSelectedPhase(event.target.value as DiorPhaseId) }}
            disabled={pending}
          >
            {view.phases.map(phase => <option key={phase.id} value={phase.id}>{t(`phase.${phase.id}`)}</option>)}
          </select>
        </label>
        <Field label={t('settings.provider')} value={profile.providerName} disabled onChange={(value) => { setProfile(current => ({ ...current, providerName: value })) }} />
        <Field label={t('settings.model')} value={profile.model} disabled={pending || !profileEditable} onChange={(value) => { setProfile(current => ({ ...current, model: value })) }} />
        <Field label={t('settings.reasoning')} value={profile.reasoningEffort} disabled={pending || !profileEditable} onChange={(value) => { setProfile(current => ({ ...current, reasoningEffort: value })) }} />
        <label className={css.field}>
          <span>{t('settings.approval')}</span>
          <select
            aria-label={t('settings.approval')}
            value={profile.approvalPolicy}
            onChange={(event) => { setProfile(current => ({ ...current, approvalPolicy: event.target.value === '' ? '' : event.target.value as DiorProviderProfileSnapshot['approvalPolicy'] })) }}
            disabled={pending || !profileEditable}
          >
            <option value="">{t('goal.notAvailable')}</option>
            <option value="manual">{t('settings.approval.manual')}</option>
            <option value="automatic">{t('settings.approval.automatic')}</option>
            <option value="required">{t('settings.approval.required')}</option>
            <option value="not-required">{t('settings.approval.notRequired')}</option>
          </select>
        </label>
        <Button variant="outline" size="sm" disabled={pending || !profileReady || !profileEditable} onClick={saveProfile}>
          {t('action.save')}
        </Button>
        {!profileEditable && <span className={css.revision}>{t('settings.readOnly')}</span>}
      </div>
      <div className={css.section}>
        <h3>{t('settings.verificationTitle')}</h3>
        <Field label={t('settings.workspacePath')} value={verification.workspacePath} disabled={pending} onChange={(value) => { setVerification(current => ({ ...current, workspacePath: value })) }} />
        <Field label={t('settings.worktreePath')} value={verification.worktreePath} disabled={pending} onChange={(value) => { setVerification(current => ({ ...current, worktreePath: value })) }} />
        <Field label={t('settings.repoIdentity')} value={verification.repoIdentity} disabled={pending} onChange={(value) => { setVerification(current => ({ ...current, repoIdentity: value })) }} />
        <Field label={t('settings.head')} value={verification.head} disabled={pending} onChange={(value) => { setVerification(current => ({ ...current, head: value })) }} />
        <Field label={t('settings.branch')} value={verification.branch} placeholder={t('settings.branchPlaceholder')} disabled={pending} onChange={(value) => { setVerification(current => ({ ...current, branch: value })) }} />
        <span className={css.artifacts}>{t('settings.artifactsCount', { count: view.verification?.artifacts.length ?? 0 })}</span>
        <Button variant="outline" size="sm" disabled={pending || !verificationReady} onClick={saveVerification}>
          {t('action.save')}
        </Button>
      </div>
      {saved && <span className={css.saved} role="status">{t('settings.saved')}</span>}
    </section>
  )
}
