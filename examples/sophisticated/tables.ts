// Table references shared by the mappings, the sources and the rules.
export const T = {
  suppliers: { db: "partners", table: "suppliers" },
  sites: { db: "partners", table: "supplier_sites" },
  orders: { db: "purchasing", table: "purchase_orders" },
  lines: { db: "purchasing", table: "po_lines" },
  items: { db: "inventory", table: "items" },
  tags: { db: "inventory", table: "tags" },
  itemTags: { db: "inventory", table: "item_tags" },
  warehouses: { db: "inventory", table: "warehouses" },
  stock: { db: "inventory", table: "stock" }
} as const;
