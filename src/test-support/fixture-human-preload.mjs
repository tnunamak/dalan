// Loaded explicitly by fixture children, not by any installed program.
import { humanSeam } from '../human-confirmation.mjs';
humanSeam.interactive = () => true;
humanSeam.typed = async (_prompt, expected) => expected;
