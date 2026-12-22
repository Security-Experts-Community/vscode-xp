import { useEffect, useMemo, useState } from 'react';
import { useSnapshot } from 'valtio';
import { useTranslations } from '~/hooks/use-translations';
import Checkbox from '~/ui/checkbox/checkbox';
import Label from '~/ui/label/label';
import SettingBox from '~/ui/setting-box/setting-box';
import Textfield from '~/ui/textfield/textfield';
import Tooltip from '~/ui/tooltip/tooltip';
import { state, useActions, useEditor } from '../../store';
import styles from './ttl-settings.module.scss';

function TTLSettings() {
  const {
    data: { ttl }
  } = useEditor();
  const translations = useTranslations();
  const { setTTL, parseTTL, toggleTTLUse } = useActions();
  const errors = useSnapshot(state.errors.general);
  const [isTTLUsed, setIsTTLUsed] = useState(!!ttl);
  const [_days, _hours, _minutes, _seconds] = useMemo(() => parseTTL(ttl!), [ttl, parseTTL]);
  const [days, setDays] = useState(_days);
  const [hours, setHours] = useState(_hours);
  const [minutes, setMinutes] = useState(_minutes);
  const [seconds, setSeconds] = useState(_seconds);
  useEffect(() => {
    setIsTTLUsed(!!ttl);
    setDays(_days); setHours(_hours); setMinutes(_minutes); setSeconds(_seconds);
  }, [ttl, _days, _hours, _minutes, _seconds]);

  const handleTTLUse = (isTTLUsed: boolean) => {
    toggleTTLUse(isTTLUsed);
    setIsTTLUsed(isTTLUsed);
  };

  const handleSetDays = (_days: string) => {
    const days = Number(_days || 0);
    setTTL(days, hours, minutes, seconds);
    setDays(days);
  };

  const handleSetHours = (_hours: string) => {
    const hours = Number(_hours || 0);
    setTTL(days, hours, minutes, seconds);
    setHours(hours);
  };

  const handleSetMinutes = (_minutes: string) => {
    const minutes = Number(_minutes || 0);
    setTTL(days, hours, minutes, seconds);
    setMinutes(minutes);
  };

  const handleSetSeconds = (input: string) => {
    const next = Number(input || 0);
    setTTL(days, hours, minutes, next);
    setSeconds(next);
  };

  return (
    <SettingBox>
      <Label>{translations.TTL}</Label>
      <div className={styles.content}>
        <Checkbox
          label={translations.RestrictTTL}
          isChecked={isTTLUsed}
          onChange={() => handleTTLUse(!isTTLUsed)}
        />
        <div className={styles.form}>
          <Tooltip title={errors.ttlDays || errors.ttl} variant="error">
            <Textfield
              type="number"
              min={0}
              max={Math.floor((2 ** 31 - 1) / 86400)}
              aria-label={translations.TTLDays}
              value={days}
              isDisabled={!isTTLUsed}
              isInvalid={!!(errors.ttlDays || errors.ttl)}
              onChange={handleSetDays}
            />
          </Tooltip>
          <span>{translations.TTLDays}</span>
          <Tooltip title={errors.ttlHours || errors.ttl} variant="error">
            <Textfield
              type="number"
              min={0}
              max={23}
              aria-label={translations.TTLHours}
              value={hours}
              isDisabled={!isTTLUsed}
              isInvalid={!!(errors.ttlHours || errors.ttl)}
              onChange={handleSetHours}
            />
          </Tooltip>
          <span>{translations.TTLHours}</span>
          <Tooltip title={errors.ttlMinutes || errors.ttl} variant="error">
            <Textfield
              type="number"
              min={0}
              max={59}
              aria-label={translations.TTLMinutes}
              value={minutes}
              isDisabled={!isTTLUsed}
              isInvalid={!!(errors.ttlMinutes || errors.ttl)}
              onChange={handleSetMinutes}
            />
          </Tooltip>
          <span>{translations.TTLMinutes}</span>
          <Tooltip title={errors.ttlSeconds || errors.ttl} variant="error">
            <Textfield
              type="number"
              min={0}
              max={59}
              aria-label={translations.TTLSeconds}
              value={seconds}
              isDisabled={!isTTLUsed}
              isInvalid={!!(errors.ttlSeconds || errors.ttl)}
              onChange={handleSetSeconds}
            />
          </Tooltip>
          <span>{translations.TTLSeconds}</span>
        </div>
      </div>
    </SettingBox>
  );
}

export default TTLSettings;
