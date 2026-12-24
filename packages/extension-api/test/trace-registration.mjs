// Loaded only in the startup tests, before the server's entry point.
import { ExtensionHost } from "@project-management/extension-api";

const register = ExtensionHost.prototype.register;
ExtensionHost.prototype.register = function (extension, grants) {
  register.call(this, extension, grants);
  console.log("registered", extension.id);
};
