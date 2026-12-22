import { useEffect } from 'react';
import { useTranslations } from '~/hooks/use-translations';
import Subheader from '~/ui/subheader/subheader';
import Button from '~/ui/button/button';
import Label from '~/ui/label/label';
import SettingBox from '~/ui/setting-box/setting-box';
import { useActions, useEditor } from '../../store';
import Attacks from './attacks/attacks';
import DataSources from './data-sources/data-sources';
import styles from './sources-and-tactics.module.scss';

function SourcesAndTactics() {
  const translations = useTranslations();
  const { profile, isMitreAttackDataLoaded, isMitreAttackDataLoading, mitreAttackDataError } = useEditor();
  const { fetchMitreAttackData } = useActions();

  useEffect(() => {
    if (profile.attacks && !isMitreAttackDataLoaded) {
      void fetchMitreAttackData();
    }
  }, [profile.attacks, isMitreAttackDataLoaded, fetchMitreAttackData]);

  return (
    <div className={styles.root}>
      <div className={styles.content}>
        <Subheader>{profile.attacks ? translations.SourcesAndTacticsTab : translations.DataSources}</Subheader>
        <DataSources />
        {profile.attacks && (isMitreAttackDataLoaded ? <Attacks /> : (
          <SettingBox>
            <Label>{translations.MITRE}</Label>
            {mitreAttackDataError ? <>
              <p role="alert">{translations.MitreAttackLoadError} {mitreAttackDataError}</p>
              <p>{translations.MitreAttackPreserved}</p>
              <Button isDisabled={isMitreAttackDataLoading} onClick={() => { void fetchMitreAttackData(); }}>
                {translations.MitreAttackRetry}
              </Button>
            </> : <p role="status">{translations.MitreAttackLoading}</p>}
          </SettingBox>
        ))}
      </div>
    </div>
  );
}

export default SourcesAndTactics;
