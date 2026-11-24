# Sidebar configuration (DocuStar/Docusaurus-compatible)

This file defines the navigation structure for the documentation site. When you add DocuStar or Docusaurus, point `sidebars` at this structure.

```ts
// sidebars.ts (reference for when the framework is added)
const sidebars = {
  docs: [
    'intro',
    {
      type: 'category',
      label: 'Architecture',
      items: ['architecture/overview'],
    },
    {
      type: 'category',
      label: 'Guides',
      items: [
        'guides/quickstart',
        'guides/x402',
        'guides/session-keys',
        'guides/custody',
      ],
    },
    {
      type: 'category',
      label: 'API Reference',
      items: ['api/authentication', 'api/bank'],
    },
    {
      type: 'category',
      label: 'Contracts',
      items: ['contracts/overview'],
    },
    {
      type: 'category',
      label: 'Security',
      items: ['security/model'],
    },
  ],
};

export default sidebars;
```

## File tree

```
docs/
├── intro.md
├── architecture/
│   └── overview.md
├── guides/
│   ├── quickstart.md
│   ├── x402.md
│   ├── session-keys.md
│   └── custody.md
├── api/
│   ├── authentication.md
│   └── bank.md
├── contracts/
│   └── overview.md
└── security/
    └── model.md
```