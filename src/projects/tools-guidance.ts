/** Shared 3-tier tool provisioning guidance injected into project task prompts and management assistant instructions. */
export const projectToolsPriorityGuidance =
  'Tool provisioning priority (strictly prefer lower-maintenance tiers first): '
  + '(1) Use the base image preinstalled toolchain (Node.js, Python/uv, git, gh, gcc/make, ripgrep, jq, Chromium, etc.) whenever sufficient. '
  + '(2) For tools or SDKs that can be declaratively installed from Debian apt or online/intranet package registries, configure precompiled image packages and setup_script (global or project computer settings) instead of uploading binaries. '
  + '(3) Use the per-project read-only tools volume (/opt/project-tools, with /opt/project-tools/bin appended at the end of PATH so it never shadows system or preinstalled binaries) ONLY for private, offline, or proprietary prebuilt binaries that cannot be installed via packages/setup_script. Updates publish an immutable revision and switch via full-volume idle rotation without interrupting running tasks.';
