import { CustomersClient } from "../sdk-local";

const CUSTOMERS_API_URL =
	process.env["CUSTOMERS_API_URL"] || "http://localhost:8002";

function getCustomersClient() {
	return new CustomersClient(CUSTOMERS_API_URL);
}

export default getCustomersClient;

export async function findCustomerForContact(authorization: string, customerId: number) {
	const customerClient = getCustomersClient();
	customerClient.setAuth(authorization.replace(/^Bearer\s+/i, ""));
	const response = await customerClient.getCustomers({ CODIGO: String(customerId), page: "1", perPage: "1" });
	return response.data?.find(row => Number(row.CODIGO) === customerId) ?? null;
}
