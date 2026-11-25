// NcdSerial is loaded the first time it is read, not when this file is. Loading it loads
// `serialport`, which has a native part; a host that only uses NcdTCP should not need that.
// Destructuring only the names you use (`const { NcdTCP } = require(...)`) does not read it.
module.exports = {
	get NcdSerial(){ return require("./lib/transport/NcdSerial.js"); },
	NcdTCP: require("./lib/transport/NcdTCP.js"),
	NcdDigiParser: require("./lib/protocol/NcdDigiParser.js"),
	serialSupport: require("./lib/transport/serialSupport.js")
};
