// A stylesheet's classes, as Pi Roam's builder gives them.
declare module "*.module.css" {
	const classes: Readonly<Record<string, string>>;
	export default classes;
}
