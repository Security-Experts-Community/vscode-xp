import { useMemo } from 'react';
import { useTranslations } from '~/hooks/use-translations';
import Header from '~/ui/header/header';
import Tabs from '~/ui/tabs/tabs';
import { useEditor } from '../../store';
import Dependencies from '../dependencies/dependencies';
import GeneralSettings from '../general-settings/general-settings';
import Metadata from '../metadata/metadata';
import SaveButton from '../save-button/save-button';
import SourcesAndTactics from '../sources-and-tactics/sources-and-tactics';
import styles from './editor.module.scss';
import SourceFiles from '~/ui/source-files/source-files';

function Editor() {
  const {
    isGeneralEditorValid,
    dependencyIssue,
    profile,
    data: { dependencies, manualDependencies }
  } = useEditor();
  const translations = useTranslations();

  const tabsData = useMemo(
    () => {
      const tabs = [
        {
          id: 'general',
          label: translations.GeneralTab,
          element: <GeneralSettings />,
          isInvalid: !isGeneralEditorValid
        }
      ];

      if (profile.dataSources || profile.attacks) tabs.push({
          id: 'sources-and-tactics',
          label: profile.attacks ? translations.SourcesAndTacticsTab : translations.DataSources,
          element: <SourcesAndTactics />,
          isInvalid: false
      });

      if (profile.manualCategories.length || Object.keys(dependencies).length || Object.keys(manualDependencies).length) {
        tabs.push({
          id: 'dependencies',
          label: translations.DependenciesTab,
          element: <Dependencies />,
          isInvalid: !!dependencyIssue
        });
      }

      return tabs;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [dependencies, manualDependencies, isGeneralEditorValid, profile, dependencyIssue]
  );

  return (
    <div className={styles.root}>
      <div className={styles.header}>
        <Header title={translations.EditorTitle} className={styles.titleRow}>
          <div className={styles.controls}>
            <SaveButton />
          </div>
          <Metadata className={styles.metadata} />
        </Header>
        <SourceFiles className={styles.sourceFiles} />
        {!isGeneralEditorValid && (
          <p className={styles.validationHint} role="status">{translations.SaveValidationHint}</p>
        )}
      </div>
      <div className={styles.content}>
        <Tabs data={tabsData} />
      </div>
    </div>
  );
}

export default Editor;
