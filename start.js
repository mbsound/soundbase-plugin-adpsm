// Keep the generated shell bootstrap intact. Install recovery once the registry is ready.
import runtime from './main.js';
import { bindRackRecovery } from './adapter.js';

export default runtime.then(bindRackRecovery);
