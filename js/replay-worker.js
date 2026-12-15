import { replay } from './replay-fit.js';

self.onmessage = ({data}) => {
  try {
    const take=replay(data,message=>self.postMessage({message}));
    self.postMessage({take},take.channels.map(ch=>ch.buffer));
  } catch (err) { self.postMessage({error:err.message}); }
};
