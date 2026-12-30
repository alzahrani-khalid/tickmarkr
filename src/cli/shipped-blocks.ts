/**
 * v3.0.0: the SHA-256 of each guidance block that a release wrote into AGENTS.md or CLAUDE.md, between its two marker lines, with the
 * first release that did. `clean --setup` replaces only a block that is one of these. tests/cli/old-setup.test.ts reads them again from
 * the tags. A release that changes AGENT_DOCS adds the one of the release before it.
 */
export const SHIPPED_BLOCKS: readonly string[] = [
  "e00cd57f7e1197ea12b8e3f82d1d5a1f899e5f160ecb3c64c04fd180f7acaa0c", // v1.33
  "ce41b2ba599c42a5f9d8d07c251ab21a9b84299220a7dbbbadb7e9115e30d88e", // v1.40
  "a808ba676c35ab4440288992ab400dd307cc78a753fb6a2de7e72e1a6102786a", // v1.86.0
  "6a2c54bfd3a25f663c8adbdb6a02fbf890492164626f02585bfdb1682a3ff3d0", // v1.89.0
  "5457140ef03b95367b153000293a77909e1deaa606b093d2198d87a5a97b49f7", // v1.90.0
  "e721bcfb47848a156575c0845e5bdcc7ede6fc5c0af4a72da9db913097d1d12f", // v2.1.2
  "e847c39a9c7636e13cf4454f0c418fbd415b83956ed6d17725d7e6be21252937", // v2.1.3
  "0250adfa63abd60e6d02a77f3c782fafee637d3f388e4b0d988c096d4b547755", // v2.3.0
  "3a120e55e327a95e20d462e7c90fe68b7eaf6f8ff7aaca96152a1d373f25042c", // v2.5.2
  "6197590479aae553afa3ddd9a0454feb93e485ac0dfd4ad36f19f5c2b7d33337", // v2.6.0
  "1421f51f42ede43f1bae82a9bdf8aa953c6aff40b116757679e64f164300dfc0", // v2.6.4
  "18aa22fa94cc9b78186f9b4a8a50843af62f1ea8cdd43e018230ff3e1fe6b071", // v2.6.5
  "23c433a760b99c03c495168b6e0b225f228f5326481ebf294b61fba949413cb1", // v2.6.7
  "e05c47c16625fe2976d77951ac8517252c05d31bb173bf7d835f0399a4b23fdb", // v2.7.6
  "e4b680d2d3ce59fb7961ce856aba7957176f9c61421db8c5b572047488002812", // v2.8.5
  "02daad1fd4c9b8e997a16768af1bbbb5a219aa409f18b816f0d527b7c5c720f4", // v2.8.7
  "8fae7f954a632146bf073db0bdbf564a9f8f99775fb1bcf1e03feb181bbae7da", // v2.9.0
];
