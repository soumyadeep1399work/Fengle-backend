// Rider ids that the STAGING ride simulator (services/rideSimulator.service.js) is currently driving. Always empty on the live server: only the
// simulator adds to it, and the simulator refuses to run unless APP_ENV=staging. PATCH /riders/me/location checks it so that the real phone, sitting
// at the tester's desk, can't overwrite the simulated position while a simulated ride is running.
module.exports = new Set();
