'use strict';
const fs = require('fs');

// Can a serial port work here? Answers without opening anything, and never throws for a reason
// to do with the host: the point is to get one clear answer on bare metal and in any container.
//
//   serialSupport()        does the serial module load
//   serialSupport(path)    and does that device exist, and may this process read and write it
//
// Returns { ok: true }, or { ok: false, reason, error } where reason is:
//   'module'      serialport or its native part will not load on this host
//   'missing'     nothing exists at the path, as when a device was not passed into a container
//   'permission'  the path exists and this process may not read and write it
//   'other'       the path could not be checked for another reason; see error
//
// A pass is not a promise. Some container device rules refuse only at the moment of opening, and
// a path that is not a serial device at all also passes. On Windows only the module is checked:
// COM ports are not files.
module.exports = function serialSupport(path){
	if(path !== undefined && (typeof path != 'string' || path.trim() === '')){
		throw new TypeError('serialSupport: path must be a non-empty string, or left out');
	}
	try{
		require('./NcdSerial.js');
	}catch(error){
		return { ok: false, reason: 'module', error: error };
	}
	if(path === undefined || process.platform == 'win32') return { ok: true };
	try{
		fs.accessSync(path, fs.constants.R_OK | fs.constants.W_OK);
	}catch(error){
		var reason = 'other';
		if(error.code == 'ENOENT' || error.code == 'ENOTDIR') reason = 'missing';
		else if(error.code == 'EACCES' || error.code == 'EPERM') reason = 'permission';
		return { ok: false, reason: reason, error: error };
	}
	return { ok: true };
};
