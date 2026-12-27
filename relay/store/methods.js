"use strict";

/**
 * Method maps are authored independently. Each method can use its own
 * group's methods and the instance fields initialized by RoomStore.
 * Inferring the full, already-combined constructor here would introduce
 * a circular dependency between all three maps.
 * @template {object} Methods
 * @param {Methods & ThisType<Methods & import("../store").StoreState>} methods
 * @returns {Methods}
 */
function defineMethods(methods) {
  return methods;
}

/**
 * Match class method descriptors and reject accidental overrides.
 * @param {object} proto
 * @param {...Record<string, (...args: never[]) => unknown>} methodMaps
 */
function installMethods(proto, ...methodMaps) {
  for (const methods of methodMaps) {
    for (const [name, fn] of Object.entries(methods)) {
      if (Object.prototype.hasOwnProperty.call(proto, name)) {
        throw new Error(`Duplicate RoomStore method: ${name}`);
      }
      Object.defineProperty(proto, name, {
        value: fn,
        writable: true,
        enumerable: false,
        configurable: true,
      });
    }
  }
}

module.exports = { defineMethods, installMethods };
