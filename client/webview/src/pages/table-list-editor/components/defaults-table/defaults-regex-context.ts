import { createContext } from 'react';
import { DefaultsKey } from '~/types';

export type DefaultsRegexTarget = { columnId: string; origin?: DefaultsKey; recordId?: string };

export const DefaultsRegexContext = createContext<(target?: DefaultsRegexTarget) => void>(() => {});
