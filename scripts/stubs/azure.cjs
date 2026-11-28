// Stands in for @azure/identity, @azure/core-auth and @azure/keyvault-keys in the builds (npm bundle and
// single binaries). The SQL Server driver (tedious) imports them for Microsoft Entra ID sign-in and Azure
// Key Vault; the CLI only signs in with a SQL Server login, so none of this runs (and ~50 MB stay out).
class Unavailable {
  constructor() {
    throw new Error("Azure authentication isn't part of the Beaver CLI");
  }
}
module.exports = {
  isTokenCredential: () => false,
  ClientSecretCredential: Unavailable,
  DefaultAzureCredential: Unavailable,
  ManagedIdentityCredential: Unavailable,
  UsernamePasswordCredential: Unavailable,
  KeyClient: Unavailable,
  CryptographyClient: Unavailable,
};
