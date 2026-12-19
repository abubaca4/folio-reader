// Keep the upload API stable while loading the actual archive/XML parser only in the worker.
export { runWorkerCover as extractCoverBlobFromFile } from '../parserClient';
