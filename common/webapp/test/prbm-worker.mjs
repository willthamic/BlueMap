import {registerHooks} from 'node:module';
import {parentPort, workerData} from 'node:worker_threads';
registerHooks({resolve(specifier, context, next) {
    try {return next(specifier, context);}
    catch (error) {if (specifier.startsWith('.')) return next(specifier + '.js', context); throw error;}
}});
globalThis.self = globalThis;
globalThis.postMessage = (message, transfer = []) => {
    parentPort.postMessage(message, transfer);
    if (transfer.some(buffer => buffer.byteLength !== 0)) throw new Error('transfer did not detach its buffer');
};
parentPort.on('message', data => self.onmessage({data}));
await import(workerData);