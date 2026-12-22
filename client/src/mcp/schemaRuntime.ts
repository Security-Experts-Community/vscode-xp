import {config} from 'zod';

// The Extension Host guards navigator access. Zod's optional JIT probe touches
// it during module loading; interpreted schemas need neither navigator nor eval.
config({jitless: true});
