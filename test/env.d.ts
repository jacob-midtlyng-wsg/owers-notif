// Vite raw imports (used to check wrangler.jsonc from tests)
declare module '*?raw' {
	const content: string
	export default content
}
