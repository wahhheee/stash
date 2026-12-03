import { useEffect, useState } from 'react';
import type { ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client';
import type { MemoryScope } from '../page-types.ts';
import { Choice, Switch } from './memory-controls.tsx';
import type { Translate } from './memory-controls.tsx';
import styles from './MemoryPanel.module.css';

export interface GlobalSettingsValues {
  defaultMemoryScope: MemoryScope;
  compactionNotes: boolean;
}
type Setting = keyof GlobalSettingsValues;

export function GlobalSettings({
  useForm,
  save,
  supported,
  t,
}: {
  useForm: <T>(select: (state: ConfigFormSnapshot<GlobalSettingsValues>) => T) => T;
  save: <K extends Setting>(key: K, value: GlobalSettingsValues[K]) => Promise<boolean>;
  supported: () => Promise<boolean>;
  t: Translate;
}) {
  const form = useForm((state) => state);
  const [available, setAvailable] = useState<boolean | null>(null);
  const [supportFailed, setSupportFailed] = useState(false);
  const [failed, setFailed] = useState<Setting | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let mounted = true;
    void supported().then(
      (value) => {
        if (mounted) setAvailable(value);
      },
      () => {
        if (mounted) setSupportFailed(true);
      },
    );
    return () => {
      mounted = false;
    };
  }, [supported]);
  const disabled = busy || form.status !== 'ready' || !form.writable;
  const update = async <K extends Setting>(key: K, value: GlobalSettingsValues[K]) => {
    setFailed(null);
    setBusy(true);
    try {
      if (!(await save(key, value))) setFailed(key);
    } catch {
      setFailed(key);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {form.status === 'unavailable' && <p role="status">{t('loadFailed')}</p>}
      <div className={styles.settingRow}>
        <div>
          <strong>{t('defaultScopeTitle')}</strong>
          <p className={styles.hint}>{t('defaultScopeHelp')}</p>
          {failed === 'defaultMemoryScope' && <p role="alert">{t('settingSaveFailed')}</p>}
        </div>
        <Choice
          label={t('defaultScopeTitle')}
          value={form.value?.defaultMemoryScope ?? 'workspace'}
          options={[
            { id: 'workspace', label: t('currentWorkspace') },
            { id: 'session', label: t('currentSession') },
          ]}
          disabled={disabled}
          onChange={(scope) => {
            if (scope === 'workspace' || scope === 'session')
              void update('defaultMemoryScope', scope);
          }}
        />
      </div>
      <div className={styles.settingRow}>
        <div>
          <strong>{t('compactTitle')}</strong>
          <p className={styles.hint}>{t('compactHelp')}</p>
          {available === false && <p className={styles.hint}>{t('compactUnsupported')}</p>}
          {supportFailed && <p role="alert">{t('loadFailed')}</p>}
          {failed === 'compactionNotes' && <p role="alert">{t('settingSaveFailed')}</p>}
        </div>
        <Switch
          label={t('compactTitle')}
          checked={form.value?.compactionNotes === true}
          disabled={disabled || available !== true}
          onChange={(next) => void update('compactionNotes', next)}
        />
      </div>
    </>
  );
}
