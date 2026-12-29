// jsdom has an XMLHttpRequest that would reach the real network. The suites
// stub `fetch`, so uploads use the fetch transport here (read at call time);
// the XHR transport has its own tests with a fake XMLHttpRequest.
import { fetchTransport, setDefaultTransport } from './src/upload/transport';

setDefaultTransport(fetchTransport());

// The page's upload queue retries after 1, 2 and 4 s; screen tests use 1 ms
// so a retried upload settles inside a test. The queue's own tests build
// queues with the real limits.
import { configureSharedUploadQueue } from './src/upload/queue';

configureSharedUploadQueue({ limits: { backoffsMs: [1, 1, 1], inProgressBackoffsMs: [1, 1, 1] } });
