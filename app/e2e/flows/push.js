// Asks the run's push server on the Mac to deliver the push named PUSH to the Simulator, and waits until
// its banner is up. PUSH_PORT and PUSH come from the flow's environment.
const r = http.get(`http://127.0.0.1:${PUSH_PORT}/push/${PUSH}`);
if (r.status !== 200) throw new Error(`push ${PUSH} failed: ${r.status} ${r.body}`);
