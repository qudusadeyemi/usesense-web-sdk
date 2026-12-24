// jsdom has an XMLHttpRequest that would reach the real network. The suites
// stub `fetch`, so uploads use the fetch transport here (read at call time);
// the XHR transport has its own tests with a fake XMLHttpRequest.
import { fetchTransport, setDefaultTransport } from './src/upload/transport';

setDefaultTransport(fetchTransport());
