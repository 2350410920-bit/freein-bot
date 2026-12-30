import { proxy } from "./_bot.js";
export const onRequest = ({ request }) => proxy(request, "/codes");
