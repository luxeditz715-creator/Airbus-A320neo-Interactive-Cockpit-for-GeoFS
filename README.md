# Airbus-A320neo-Interactive-Cockpit-for-GeoFS
Here is a addon for the new a320neo in GeoFS, which adds interactive swithces and buttons and it exactly works like a 1:1 Airbus A320neo. Enjoy!
GeoFS A320neo Interactive Cockpit, version 0.9.1

A Tampermonkey userscript that makes the GeoFS A320neo cockpit clickable and connects it to a simplified A320 systems model.

Status: on the live site, version 0.9.0 could not be clicked at all. Version 0.9.1 fixes the cause, but the fix has so far been tested only in a local test rig that imitates GeoFS.

Install
Install the Tampermonkey extension in your browser.
Tampermonkey > Create a new script. Delete the template, paste the whole of GeoFS-A320neo-Cockpit.user.js, then save.
In Chrome or Edge, if the script does not start, open the Tampermonkey extension details and turn on Allow User Scripts (or Developer mode on older versions).
Open https://www.geo-fs.com/geofs.php, load the Airbus A320neo and switch to the cockpit view.
Wait for Cockpit ready at the bottom left.

Nothing else needs to be installed. The control geometry is inside the script. It is derived from GeoFS's own cockpit model, so keep the script for personal use.

To remove it, disable the script in Tampermonkey and reload.

Using the controls

Hover over a control to see its name, its position and how to operate it.

Control	How to operate
Pushbutton, key	Click
Rotary selector	Left or right click, or mouse wheel
Knob (FCU, baro, radio)	Wheel or drag to turn (Shift = 10 times faster), click to push, right-click to pull
Toggle switch	Click to move up, right-click to move down, or wheel
Guarded button	Click lifts the guard, click again presses, right-click closes
Fire pushbutton	Click lifts, click pushes, click again resets
Lever, trim wheel	Click, right-click or wheel
Settings (the "A320 ⚙" button, bottom left)
Ready to fly / Cold & dark: set the whole cockpit to one of two starting states. The cockpit loads Ready to fly.
Sounds, Night panel backlight.
Keep GeoFS PFD / ND / N1: use GeoFS's own screens instead of the new ones.
Fast IRS align (60 s): on by default. Turn it off for a 10-minute alignment.

APU start takes about 25 s and engine start about 30 s.

What actually moves the aircraft
Native (sent to GeoFS)
Gear lever and gravity extension, flap lever, speed brake (including ground spoiler arm), parking brake.
Thrust levers and reverse. GeoFS has one throttle, so both levers move together.
Pitch trim wheels.
FCU speed, heading, altitude, vertical speed, SPD/MACH, AP1/AP2, LOC and APPR (GeoFS NAV mode), EXPED.
Engine master switches. GeoFS has one engine on/off flag, so GeoFS engines run while either master is on.
NAV backup tuning on the RMP (GeoFS NAV and ADF radios).
Partly native
A/THR: GeoFS cannot separate autothrottle from its autopilot.
Autobrake: applies GeoFS brakes during the rollout.
Engine mode selector and manual start: the start sequence is simulated, then GeoFS is told to start.
Simulated inside the script only

Electrics, APU, engine start sequence, fuel tanks and pumps, hydraulics, bleed, air conditioning, pressurisation, ADIRS, anti-ice, fire protection, ECAM, clock, radios, transponder, rudder trim (no effect on the aircraft) and cabin signs.

Some of these are shallow. They change a position, a lamp or a memo line and little else:

Audio control panels: keys and knobs light and turn, but there is no audio.
Call buttons and CVR test: a chime or message only.

Radio frequencies and the squawk code are not transmitted to anyone.

Values that are estimates, not GeoFS telemetry

GeoFS supplies engine rpm, which drives N1. N2, EGT, fuel flow, fuel on board, temperatures, pressures and electrical values are calculated by the script.

Controls that do nothing (66, plus 14 indicator lamps and gauges)

These move, and some light up or show a message, but no system responds. CONTROL_INVENTORY.csv lists each one as VISUAL/INOP.

Exterior lights: beacon, nav and logo, wing, runway turn-off, nose. GeoFS has no verified control for them. Strobe and landing lights only add an E/WD memo.
Switches you might expect to work: wipers, rain repellent, weather radar panel, GPWS TERR, G/S, FLAP and LDG FLAP 3, commercial power, cabin fans, GEN 1 LINE, emergency generator test, transponder system and altitude reporting, the DMC and ECAM/ND source selectors (the PFD/ND XFR buttons do work), standby BUGS.
Other: speakers, reading and floor lights, foot warmers, standby compass light, hydraulic leak valves, FADEC ground power, data loading, ATC MSG, AIDS and DFDR buttons, APU extinguisher test and reset, ELT, oxygen timer reset, cockpit door video, ACP INT/RAD, maintenance items.
Other limits
Circuit breakers, DCDU and sidestick priority lamps are static.
There is no navaid database, so ND VOR.D, NDB and ARPT show only "F-PLN ONLY".
Managed NAV is a simple steer-to-next-waypoint on the GeoFS flight plan. It is not a full FMGS.
Weather radar and terrain show no data.
ET and CHR freeze while GeoFS is paused. They reset if you reload the page or change aircraft. UTC always follows your computer's UTC time.
GeoFS version assumptions

The GeoFS functions used were checked against a public copy of GeoFS client code of unknown date, not against the live site. They include geofs.autopilot, geofs.animation.values, controls (gear, flaps, airbrakes, throttle, trim, brakes, setters), geofs.aircraft.instance engine start and stop, geofs.radio tuning and geofs.flightPlan.waypointArray. The 3D view assumes the current A320neo cockpit model and Cesium (tested with 1.136). A GeoFS update to the cockpit model would misalign the controls.

If something is wrong

Click A320 ⚙, then click a switch that does not work, and take a screenshot with the panel open. The blue text shows what your click landed on. Or open the browser console (F12) and look for lines starting [A320 cockpit]. A screenshot and those lines are enough to diagnose most problems.

Source layout

src/ holds the modules in load order (10 to 90). sh tools/build.sh joins them into the userscript. tools/spec.py, geo.py and build_data.py record how controls were mapped. Regenerating src/10_data.js needs the original model files and their original folder paths, which are not included.
