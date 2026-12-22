def connect(settings):
    network = settings["network"]

    return f"{network['host']} with a {network['timeout']} second timeout"
